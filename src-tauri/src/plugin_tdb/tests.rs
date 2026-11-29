use super::*;

fn run(
    store: &Databases,
    owner: &str,
    db: &str,
    writable: bool,
    protocol: Protocol,
    cmd: Value,
) -> Result<Value> {
    let job = Job {
        owner: owner.into(),
        declaration: Declaration {
            name: db.into(),
            dimension: 2,
            dtype: Dtype::F32,
            options: Value::Null,
        },
        timeout_ms: None,
        console_options: None,
        native_hook: false,
        destinations: vec![],
        protocol,
        writable,
        command_json: cmd.to_string(),
    };
    serde_json::from_str(&store.run(job, "test", QueryControl::default(), None)?)
        .map_err(|_| invalid("响应 JSON 无效"))
}

#[test]
fn 协议数据类型和事务回滚() {
    let temp = tempfile::tempdir().unwrap();
    let store = Databases::new(temp.path().into());
    for (dtype, vector) in [
        (Dtype::F16, json!([0.5, -1.5])),
        (
            Dtype::U64,
            json!(["18446744073709551615", "9007199254740993"]),
        ),
    ] {
        let name = format!("{dtype:?}");
        let call = |protocol, cmd: Value| {
            let job = Job {
                owner: "甲".into(),
                declaration: Declaration {
                    name: name.clone(),
                    dimension: 2,
                    dtype: dtype.clone(),
                    options: Value::Null,
                },
                destinations: vec![],
                writable: true,
                native_hook: false,
                protocol,
                command_json: cmd.to_string(),
                console_options: None,
                timeout_ms: None,
            };
            store
                .run(job, "vectors", QueryControl::default(), None)
                .and_then(|raw| {
                    serde_json::from_str::<Value>(&raw).map_err(|_| invalid("响应无效"))
                })
        };
        call(
            Protocol::Core,
            json!({"operation":"insertWithId","id":"44","payload":{"v":1},"vector":vector}),
        )
        .unwrap();
        assert_eq!(
            call(Protocol::Core, json!({"operation":"get","id":"44"})).unwrap()["vector"],
            vector
        );
        assert!(call(Protocol::Core,json!({"operation":"commitTransaction","operations":[{"op":"insert","id":"45","vector":vector,"payload":null},{"op":"insert","id":"44","vector":vector,"payload":null}]})).is_err());
        assert_eq!(
            call(Protocol::Core, json!({"operation":"contains","id":"45"})).unwrap(),
            false
        );
        let data=call(Protocol::ConsoleEnvelope,json!({"version":1,"requestId":"vectors","command":{"operation":"getNodes","ids":["44"]}})).unwrap();
        assert_eq!(data["requestId"], "vectors");
        assert_eq!(data["data"]["nodes"][0]["vector"], vector);
    }
}

#[test]
fn 命名图文档检索快照和迁移() {
    let temp = tempfile::tempdir().unwrap();
    let store = Databases::new(temp.path().into());
    let db = |name: &str, dimension| Declaration {
        name: name.into(),
        dimension,
        dtype: Dtype::F32,
        options: Value::Null,
    };
    let call = |protocol, cmd: Value| {
        let job = Job {
            owner: "甲".into(),
            declaration: db("源", 2),
            destinations: vec![db("副本", 2), db("迁移", 3)],
            writable: true,
            native_hook: false,
            protocol,
            command_json: cmd.to_string(),
            console_options: None,
            timeout_ms: None,
        };
        let raw = store
            .run(job, "snap", QueryControl::default(), None)
            .unwrap();
        serde_json::from_str::<Value>(&raw).unwrap()
    };
    call(Protocol::Documents, json!({"operation":"list_uploads"}));
    call(Protocol::NamedGraphs, json!({"operation":"list"}));
    call(Protocol::Quiver, json!({"operation":"stats"}));
    call(
        Protocol::Core,
        json!({"operation":"insertWithId","id":"1","vector":[0.5,0],"payload":{"title":"月亮"}}),
    );
    call(
        Protocol::Core,
        json!({"operation":"indexText","id":"1","text":"moon rabbit"}),
    );
    call(Protocol::Core, json!({"operation":"buildTextIndex"}));
    let hits = call(
        Protocol::Core,
        json!({"operation":"searchHybrid","vector":[1,0],"text":"moon","config":{"topK":1,"forceBruteForce":true,"enableTextHybridSearch":true}}),
    );
    assert_eq!(hits[0]["id"], "1");
    call(Protocol::Pelorus, json!({"operation":"build"}));
    call(
        Protocol::Pelorus,
        json!({"operation":"search","vector":[0.5,0]}),
    );
    call(
        Protocol::Core,
        json!({"operation":"createSnapshot","snapshot":"s","generationId":"v1"}),
    );
    call(
        Protocol::Core,
        json!({"operation":"verifySnapshot","snapshot":"s"}),
    );
    call(
        Protocol::Core,
        json!({"operation":"restoreSnapshot","snapshot":"s","destination":"副本"}),
    );
    let row = run(
        &store,
        "甲",
        "副本",
        true,
        Protocol::Core,
        json!({"operation":"get","id":"1"}),
    )
    .unwrap();
    assert_eq!(row["payload"]["title"], "月亮");
    let migrated = call(
        Protocol::Core,
        json!({"operation":"migrate","destination":"迁移"}),
    );
    assert_eq!(migrated, json!(["1"]));
}

#[test]
fn 检索回调与取消() {
    let temp = tempfile::tempdir().unwrap();
    let store = Databases::new(temp.path().into());
    let call = |cmd: Value, control, callback| {
        store.run(
            Job {
                owner: "甲".into(),
                declaration: Declaration {
                    name: "回调".into(),
                    dimension: 2,
                    dtype: Dtype::F32,
                    options: Value::Null,
                },
                destinations: vec![],
                writable: true,
                native_hook: false,
                protocol: Protocol::Core,
                command_json: cmd.to_string(),
                console_options: None,
                timeout_ms: None,
            },
            "hook",
            control,
            callback,
        )
    };
    call(
        json!({"operation":"insert","vector":[1,0],"payload":{}}),
        QueryControl::default(),
        None,
    )
    .unwrap();
    call(
        json!({"operation":"setHook","name":"重排","stages":["onPostSearch"]}),
        QueryControl::default(),
        None,
    )
    .unwrap();
    let callback: hooks::Callback = Arc::new(|name, stage, mut rows| {
        assert_eq!((name, stage), ("重排", "onPostSearch"));
        rows[0]["payload"] = json!({"hook":true});
        Ok(rows)
    });
    let res = call(
        json!({"operation":"searchAdvanced","vector":[1,0]}),
        QueryControl::default(),
        Some(callback),
    )
    .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&res).unwrap()[0]["payload"]["hook"],
        true
    );
    let cancelled = QueryControl::default();
    cancelled.cancel();
    assert_eq!(
        call(
            json!({"operation":"mutate","query":"CREATE (n)"}),
            cancelled,
            None
        )
        .unwrap_err()
        .code(),
        "TDB_QUERY_CANCELLED"
    );
    assert_eq!(
        call(
            json!({"operation":"nodeCount"}),
            QueryControl::default(),
            None
        )
        .unwrap(),
        "1"
    );
}

#[test]
fn 文档和命名图写入及事务重试() {
    let temp = tempfile::tempdir().unwrap();
    let store = Databases::new(temp.path().into());
    let call = |p, c| run(&store, "甲", "故事", true, p, c).unwrap();
    let doc = call(
        Protocol::Documents,
        json!({"operation":"put","document":{"source_id":"story","source_revision":"v1","parser_id":"plain","content":"moon","root":{"id":"21","vector":[0.3,0]},"blocks":[]}}),
    );
    assert_eq!(
        call(
            Protocol::Documents,
            json!({"operation":"get","document_id":"21"})
        )["revision"],
        doc["revision"]
    );
    let graph = call(
        Protocol::NamedGraphs,
        json!({"operation":"put","graph":{"graph_id":"地点","members":["21"]}}),
    );
    assert_eq!(
        call(
            Protocol::NamedGraphs,
            json!({"operation":"get","graph_id":"地点"})
        )["revision"],
        graph["revision"]
    );
    let revision = call(
        Protocol::Console,
        json!({"operation":"getNodes","ids":["21"],"withRevision":true}),
    )["revision"]
        .clone();
    let command = json!({"operation":"guardedTransaction","expectedRevision":revision,"idempotencyKey":"same","operations":[{"op":"insert","vector":[0.1,0.2],"payload":{}}]});
    let first = call(Protocol::Console, command.clone());
    let repeat = call(Protocol::Console, command);
    assert_eq!(first["createdIds"], repeat["createdIds"]);
    assert_eq!(repeat["replayed"], true);
    let target = &first["createdIds"][0];
    call(
        Protocol::Core,
        json!({"operation":"link","source":"21","target":target,"label":"ref","weight":1}),
    );
    let subgraph = call(
        Protocol::Core,
        json!({"operation":"querySubgraph","id":target,"config":{"direction":"incoming","maxDepth":2}}),
    );
    assert_eq!(subgraph["edges"][0]["source"], "21");
    let path = call(
        Protocol::Core,
        json!({"operation":"shortestPathBidirectional","source":"21","target":target}),
    );
    assert_eq!(path["path"], json!(["21", target]));
}

#[test]
fn 原生写入不受控制台的千行预算影响() {
    let temp = tempfile::tempdir().unwrap();
    let store = Databases::new(temp.path().into());
    let rows = vec![json!({"vector":[0.1,0.2],"payload":{}}); 1001];
    run(
        &store,
        "甲",
        "批量",
        true,
        Protocol::Core,
        json!({"operation":"batchInsert","records":rows}),
    )
    .unwrap();
    let mutation = json!({"operation":"mutate","query":"MATCH (n) DELETE n"});
    assert!(run(
        &store,
        "甲",
        "批量",
        true,
        Protocol::Console,
        mutation.clone()
    )
    .is_err());
    assert_eq!(
        run(&store, "甲", "批量", true, Protocol::Core, mutation).unwrap()["affected"],
        1001
    );
}

#[test]
fn 宿主安装目录的原生钩子按名称加载() {
    let dir = tempfile::tempdir().unwrap();
    assert!(hooks::native_in(dir.path(), "../fixture").is_err());
    let source = dir.path().join("fixture.rs");
    std::fs::write(&source,r#"
#[no_mangle]
pub extern "C" fn trivium_hook_abi_version()->u32 {2}
#[no_mangle]
pub extern "C" fn trivium_hook_invoke_v2(_:u32,_:*const f32,_:usize,_:*mut u8,_:usize,_:*mut usize)->i32 {47}
"#).unwrap();
    let status = std::process::Command::new("rustc")
        .arg("--crate-type=cdylib")
        .arg("--edition=2021")
        .arg(&source)
        .arg("-o")
        .arg(dir.path().join("fixture.dll"))
        .status()
        .unwrap();
    assert!(status.success());
    let hook = hooks::native_in(dir.path(), "fixture").unwrap();
    let mut db = Database::<f32>::open(path_str(&dir.path().join("test.tdb")).unwrap(), 2).unwrap();
    db.set_hook(hook).unwrap();
    db.insert(&[1., 0.], json!({})).unwrap();
    let error = db
        .search_advanced(&[1., 0.], &triviumdb::SearchConfig::default())
        .unwrap_err();
    assert!(error.to_string().contains("47"));
    db.clear_hook();
    let result = db
        .search_advanced(&[1., 0.], &triviumdb::SearchConfig::default())
        .unwrap();
    assert_eq!(result.len(), 1);
}

#[test]
fn tql_parameters_transactions_and_isolation() {
    let temp = tempfile::tempdir().unwrap();
    let store = Databases::new(temp.path().into());
    let call = |p, c| run(&store, "甲", "memory", true, p, c).unwrap();
    let id = "9007199254740993";
    call(
        Protocol::Core,
        json!({"operation":"insertWithId","id":id,"vector":[1,0],"payload":{"name":"甲"}}),
    );
    let query = "MATCH (n) WHERE n.name == $who RETURN n";
    for explain in [
        "EXPLAIN MATCH (n) RETURN n",
        "EXPLAIN ANALYZE MATCH (n) RETURN n",
    ] {
        let result = call(Protocol::Core, json!({"operation":"query","query":explain}));
        assert!(result["rowCount"].as_u64().unwrap() > 0);
    }
    let plan = call(Protocol::Core, json!({"operation":"prepare","query":query}));
    assert_eq!(plan["parameters"], json!(["who"]));
    let result = call(
        Protocol::Core,
        json!({"operation":"query","query":query,"parameters":{"who":"甲"}}),
    );
    assert_eq!(result["rows"][0]["n"]["id"], id);
    assert!(run(
        &store,
        "甲",
        "memory",
        false,
        Protocol::Core,
        json!({"operation":"mutate","query":"CREATE (n)"})
    )
    .is_err());
    assert!(run(
        &store,
        "甲",
        "memory",
        false,
        Protocol::Core,
        json!({"operation":"query","query":"CREATE (n)"})
    )
    .is_err());
    assert_eq!(
        call(
            Protocol::Core,
            json!({"operation":"mutate","query":"CREATE (n {name: \"乙\"})"})
        )["affected"],
        1
    );
    assert_eq!(call(Protocol::Core, json!({"operation":"nodeCount"})), 2);
    for op in ["put", "clear_index", "abort_upload"] {
        assert!(run(
            &store,
            "甲",
            "memory",
            false,
            Protocol::Documents,
            json!({"operation":op})
        )
        .is_err());
    }
    assert_eq!(
        run(
            &store,
            "乙",
            "memory",
            true,
            Protocol::Core,
            json!({"operation":"nodeCount"})
        )
        .unwrap(),
        0
    );
    call(Protocol::Core, json!({"operation":"close"}));
    assert_eq!(
        run(
            &store,
            "甲",
            "memory",
            false,
            Protocol::Core,
            json!({"operation":"nodeCount"})
        )
        .unwrap(),
        2
    );
}
