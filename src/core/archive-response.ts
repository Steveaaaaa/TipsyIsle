import { diagnosticLabel, recordDiagnostic } from './diagnostics';

export class ArchiveTruncation extends Error {}

export function jsonTailMissing(text: string, error: unknown) {
    if (!/^[{\[]/.test(text) || !(error instanceof SyntaxError)) return false;
    const position = /(?:position|column) (\d+)/i.exec(error.message);
    return /unexpected end|end of (?:json|data|input)|unterminated string/i.test(error.message)
        || !!position && Number(position[1]) >= text.length;
}

export function archiveFailure(code: string, message: string, body = ''): never {
    const excerpt = body.replace(/(?:"(?:api[_-]?key|authorization|password|access_token)"\s*:\s*"[^"]*"?|data:[^\s"']+|Bearer\s+[^\s"']+|[A-Za-z0-9+/=_-]{32,})/gi,'[已省略]').trim().slice(-120);
    recordDiagnostic('生成','场景归档','失败',{code, detail:excerpt ? `响应末段：${diagnosticLabel(excerpt)}` : undefined});
    throw code === 'ARCHIVE_LENGTH' || code === 'ARCHIVE_TRUNCATED_JSON' ? new ArchiveTruncation(message) : new Error(message);
}

function stripReasoningPrefix(text: string): string {
    return text.replace(/^(?:<(?:think|thought|thinking|reasoning)\b[^>]*>[\s\S]*?<\/(?:think|thought|thinking|reasoning)>\s*)+/i, '').trim();
}

function stripTrailingCommas(json: string): string {
    let out = '';
    let inString = false;
    let escaped = false;
    for (let i = 0; i < json.length; i++) {
        const ch = json[i];
        if (inString) {
            out += ch;
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') {
            inString = true;
            out += ch;
            continue;
        }
        if (ch === ',') {
            let j = i + 1;
            while (j < json.length && /\s/.test(json[j])) j++;
            if (json[j] === '}' || json[j] === ']') continue;
        }
        out += ch;
    }
    return out;
}

function extractBalancedObjects(text: string): { objects: string[]; unclosedStart: number } {
    const objects: string[] = [];
    let inString = false;
    let escaped = false;
    let depth = 0;
    let start = -1;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') { inString = true; continue; }
        if (ch === '{') {
            if (depth === 0) start = i;
            depth++;
        } else if (ch === '}' && depth > 0) {
            depth--;
            if (depth === 0 && start >= 0) {
                objects.push(text.slice(start, i + 1));
                start = -1;
            }
        }
    }
    return { objects, unclosedStart: depth > 0 ? start : -1 };
}

function tryParseJson(raw: string): { ok: true; value: any } | { ok: false; error: unknown } {
    const candidate = raw.trim();
    try { return { ok: true, value: JSON.parse(candidate) }; } catch (firstError) {
        const cleaned = stripTrailingCommas(candidate);
        if (cleaned !== candidate) {
            try { return { ok: true, value: JSON.parse(cleaned) }; } catch { /* fall through */ }
        }
        return { ok: false, error: firstError };
    }
}

export function parseArchiveResponse(content: string, finishReason?: string) {
    if (/^(length|max_tokens|max_output_tokens)$/i.test(finishReason ?? '')) archiveFailure('ARCHIVE_LENGTH','摘要输出被截断（达到回复上限）；本批未保存。',content);
    if (/^(content_filter|safety|refusal|blocked|prohibited_content)$/i.test(finishReason ?? '')) archiveFailure('ARCHIVE_FILTER','摘要触发内容拦截；本批未保存。');
    const text = stripReasoningPrefix(content.trim());
    if (!text) archiveFailure('ARCHIVE_EMPTY','中转站返回空响应或没有摘要正文；本批未保存。');
    if (text.startsWith('<')) archiveFailure('ARCHIVE_HTML','摘要连接返回 HTML 或标记文本，而非 JSON；请检查接口地址。');
    const unfenced = text.startsWith('```') ? text.replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'').trim() : text;
    const direct = tryParseJson(unfenced);
    if (direct.ok) return direct.value;

    const fencedMatches = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(match => match[1].trim()).filter(Boolean);
    for (let i = fencedMatches.length - 1; i >= 0; i--) {
        const parsed = tryParseJson(fencedMatches[i]);
        if (parsed.ok) return parsed.value;
    }

    const { objects, unclosedStart } = extractBalancedObjects(unfenced);
    for (let i = objects.length - 1; i >= 0; i--) {
        const parsed = tryParseJson(objects[i]);
        if (parsed.ok) return parsed.value;
    }

    if (/^null\.?$/i.test(unfenced)) return null;

    const truncatedTarget = unclosedStart >= 0 ? unfenced.slice(unclosedStart) : unfenced;
    if (unclosedStart >= 0 || jsonTailMissing(truncatedTarget, direct.error)) {
        archiveFailure('ARCHIVE_TRUNCATED_JSON','摘要不是完整的 JSON：尾部被截断；本批未保存。',unfenced);
    }
    archiveFailure('ARCHIVE_INVALID_JSON','摘要不是完整的 JSON，可能中途截断或夹带了说明；本批未保存。',unfenced);
}
