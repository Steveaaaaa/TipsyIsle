import { hostMessageHidden } from '../compatibility/chat-message-codec';
import { sceneRevision, type SceneArc } from '../pipeline/scene-arcs';
import { projectLedger, type FactChange, type LedgerAction, type LedgerEntry } from '../pipeline/temporal-ledger';
import { volumeSignature, type VolumeSummary } from '../pipeline/volume-summary';
import type { ChatMessageNode } from '../types';
import { activePath, swipeId, withSwipe } from './chat-tree';
import { routeContent } from './route-message-data';

function visibleNodes(path: ChatMessageNode[], chatMetadata?: Record<string, unknown>): ChatMessageNode[] {
    return path
        .filter(node => !hostMessageHidden(node, chatMetadata) && !node.extra?.tipsy_generation_incomplete && !node.extra?.tipsy_generation_terminal)
        .map(node => {
            const content = routeContent(node, chatMetadata);
            return content === node.content ? node : { ...node, content };
        });
}

function remapAnchor<T extends { messageId: string }>(anchor: T, oldId: string, newId: string): T {
    return anchor.messageId === oldId ? { ...anchor, messageId: newId } : anchor;
}

function remapFactChange(change: FactChange, oldId: string, newId: string): FactChange {
    if (change.kind === 'add') {
        const fact = change.fact;
        const validFrom = remapAnchor(fact.validFrom, oldId, newId);
        const validUntil = fact.validUntil ? remapAnchor(fact.validUntil, oldId, newId) : undefined;
        if (validFrom === fact.validFrom && validUntil === fact.validUntil) return change;
        return { kind: 'add', fact: { ...fact, validFrom, ...(validUntil ? { validUntil } : {}) } };
    }
    const until = remapAnchor(change.until, oldId, newId);
    return until === change.until ? change : { ...change, until };
}

function remapLedgerAction(action: LedgerAction, oldId: string, newId: string): LedgerAction {
    if (action.kind === 'add') {
        const fact = action.fact;
        const validFrom = remapAnchor(fact.validFrom, oldId, newId);
        const validUntil = fact.validUntil ? remapAnchor(fact.validUntil, oldId, newId) : undefined;
        if (validFrom === fact.validFrom && validUntil === fact.validUntil) return action;
        return { kind: 'add', fact: { ...fact, validFrom, ...(validUntil ? { validUntil } : {}) } };
    }
    if (action.kind === 'edit') {
        const validFrom = remapAnchor(action.fields.validFrom, oldId, newId);
        const validUntil = action.fields.validUntil ? remapAnchor(action.fields.validUntil, oldId, newId) : undefined;
        if (validFrom === action.fields.validFrom && validUntil === action.fields.validUntil) return action;
        return { ...action, fields: { ...action.fields, validFrom, ...(action.fields.validUntil ? { validUntil } : {}) } };
    }
    return action;
}

function sliceByFloors(nodes: ChatMessageNode[], fromFloor: number, toFloor: number): ChatMessageNode[] | undefined {
    const start = nodes.findIndex(node => node.floor + 1 === fromFloor);
    const end = nodes.findIndex(node => node.floor + 1 === toFloor);
    if (start < 0 || end < start) return undefined;
    return nodes.slice(start, end + 1);
}

function remapArcOnPath(
    arc: SceneArc,
    oldVisible: ChatMessageNode[],
    newVisible: ChatMessageNode[],
    oldId: string,
    newId: string,
    newBranchId?: string,
): SceneArc | undefined {
    const oldSlice = sliceByFloors(oldVisible, arc.time.fromFloor, arc.time.toFloor);
    const newSlice = sliceByFloors(newVisible, arc.time.fromFloor, arc.time.toFloor);
    if (!oldSlice || !newSlice) return undefined;
    if (sceneRevision(oldSlice) !== arc.revision) return undefined;
    return {
        ...arc,
        ...(newBranchId ? { branchId: newBranchId } : {}),
        revision: sceneRevision(newSlice),
        time: {
            ...arc.time,
            upToMessageId: arc.time.upToMessageId === oldId ? newId : arc.time.upToMessageId,
        },
        factChanges: arc.factChanges?.map(change => remapFactChange(change, oldId, newId)),
    };
}

function remapEntryOnPath(
    entry: LedgerEntry,
    oldVisible: ChatMessageNode[],
    newVisible: ChatMessageNode[],
    oldId: string,
    newId: string,
    newBranchId?: string,
): LedgerEntry | undefined {
    if (sceneRevision(oldVisible) !== entry.revision) return undefined;
    return {
        ...entry,
        ...(newBranchId ? { branchId: newBranchId } : {}),
        upToMessageId: entry.upToMessageId === oldId ? newId : entry.upToMessageId,
        revision: sceneRevision(newVisible),
        action: remapLedgerAction(entry.action, oldId, newId),
    };
}

function remapVolumesForNode(
    volumes: VolumeSummary[],
    oldVisible: ChatMessageNode[],
    newVisible: ChatMessageNode[],
    oldId: string,
    newId: string,
    oldArcsById: Map<string, SceneArc>,
    newArcsById: Map<string, SceneArc>,
    oldEntries: LedgerEntry[],
    newEntries: LedgerEntry[],
    newBranchId?: string,
): VolumeSummary[] {
    const oldArcsAll = [...oldArcsById.values()];
    const newArcsAll = [...newArcsById.values()];
    const oldFacts = projectLedger(oldArcsAll, oldEntries, oldVisible).facts;
    const newFacts = projectLedger(newArcsAll, newEntries, newVisible).facts;
    const landmarksFor = (group: SceneArc[], facts: typeof oldFacts) =>
        facts
            .filter(fact => fact.category === 'milestone' && fact.validFrom.floor >= group[0].time.fromFloor && fact.validFrom.floor <= group[group.length - 1].time.toFloor)
            .map(fact => `[第${fact.validFrom.floor}楼·${fact.validFrom.storyTime}] ${fact.statement}`);

    const result: VolumeSummary[] = [];
    for (const volume of volumes) {
        const oldGroup = volume.arcIds.map(id => oldArcsById.get(id)).filter((arc): arc is SceneArc => !!arc);
        const newGroup = volume.arcIds.map(id => newArcsById.get(id)).filter((arc): arc is SceneArc => !!arc);
        if (oldGroup.length !== volume.arcIds.length || newGroup.length !== volume.arcIds.length) {
            result.push({
                ...volume,
                ...(newBranchId ? { branchId: newBranchId } : {}),
                upToMessageId: volume.upToMessageId === oldId ? newId : volume.upToMessageId,
            });
            continue;
        }
        const expectedOld = volumeSignature(oldGroup, landmarksFor(oldGroup, oldFacts));
        if (volume.revision !== expectedOld) continue;
        result.push({
            ...volume,
            ...(newBranchId ? { branchId: newBranchId } : {}),
            upToMessageId: volume.upToMessageId === oldId ? newId : volume.upToMessageId,
            revision: volumeSignature(newGroup, landmarksFor(newGroup, newFacts)),
        });
    }
    return result;
}

/**
 * Remaps scene arcs, manual ledger entries and volume summaries hosted on a cloned
 * fork point (`retryStoryFrom`) so the forked branch inherits ledger data attached to that floor.
 */
export function remapForkPointLedger(
    source: ChatMessageNode,
    copy: ChatMessageNode,
    prefixPath: ChatMessageNode[],
    selectedKey: string,
    forkBranchId: string,
    oldMetadata?: Record<string, unknown>,
    newMetadata?: Record<string, unknown>,
): void {
    const oldArcs = source.sceneArcs?.filter(arc => arc.time.upToMessageId === source.id && arc.time.swipeId === selectedKey) ?? [];
    const oldEntries = source.ledgerEntries?.filter(entry => entry.upToMessageId === source.id && entry.swipeId === selectedKey) ?? [];
    const oldVolumes = source.volumes?.filter(volume => volume.upToMessageId === source.id && volume.swipeId === selectedKey) ?? [];

    if (!oldArcs.length && !oldEntries.length && !oldVolumes.length) {
        copy.sceneArcs = undefined;
        copy.ledgerEntries = undefined;
        copy.volumes = undefined;
        return;
    }

    const oldVisible = visibleNodes(prefixPath, oldMetadata);
    const newVisible = visibleNodes([...prefixPath.slice(0, -1), copy], newMetadata);

    const nextArcs = oldArcs
        .map(arc => remapArcOnPath(arc, oldVisible, newVisible, source.id, copy.id, forkBranchId))
        .filter((arc): arc is SceneArc => !!arc);
    const nextEntries = oldEntries
        .map(entry => remapEntryOnPath(entry, oldVisible, newVisible, source.id, copy.id, forkBranchId))
        .filter((entry): entry is LedgerEntry => !!entry);

    copy.sceneArcs = nextArcs.length ? nextArcs : undefined;
    copy.ledgerEntries = nextEntries.length ? nextEntries : undefined;

    if (oldVolumes.length) {
        const oldArcsById = new Map<string, SceneArc>();
        const newArcsById = new Map<string, SceneArc>();
        for (const node of oldVisible) for (const arc of node.sceneArcs ?? []) oldArcsById.set(arc.id, arc);
        for (const node of newVisible.slice(0, -1)) for (const arc of node.sceneArcs ?? []) newArcsById.set(arc.id, arc);
        for (const arc of nextArcs) newArcsById.set(arc.id, arc);
        const pathOldEntries = oldVisible.flatMap(node => node.ledgerEntries ?? []);
        const pathNewEntries = [...newVisible.slice(0, -1).flatMap(node => node.ledgerEntries ?? []), ...nextEntries];
        const nextVolumes = remapVolumesForNode(
            oldVolumes, oldVisible, newVisible, source.id, copy.id,
            oldArcsById, newArcsById, pathOldEntries, pathNewEntries, forkBranchId,
        );
        copy.volumes = nextVolumes.length ? nextVolumes : undefined;
    } else {
        copy.volumes = undefined;
    }
}

/**
 * Remaps scene arcs, ledger entries and volumes across `copy` and its descendants
 * after `preserveReplyVersion` moves an existing route's node from `oldId` to `newId`.
 */
export function remapPreservedRouteLedger(
    messages: ChatMessageNode[],
    oldId: string,
    newId: string,
    descendantIds: ReadonlySet<string>,
    chatMetadata?: Record<string, unknown>,
): void {
    const affected = messages.filter(node => node.id !== oldId && (node.id === newId || descendantIds.has(node.id)));
    if (!affected.some(node => node.sceneArcs?.length || node.ledgerEntries?.length || node.volumes?.length)) return;

    const oldArcMap = new Map<string, SceneArc>();
    for (const node of messages) for (const arc of node.sceneArcs ?? []) oldArcMap.set(arc.id, arc);

    const buildVisiblePair = (target: ChatMessageNode, targetSwipeId: string) => {
        const swipeIdx = target.swipes.findIndex((_, index) => swipeId(target, index) === targetSwipeId);
        const newPath = activePath(messages, target.id).map(item => item.id === target.id && swipeIdx >= 0 ? withSwipe(item, swipeIdx) : item);
        const oldPath = newPath.map(item => item.id === newId ? { ...item, id: oldId, messageId: oldId } : item);
        return {
            oldVisible: visibleNodes(oldPath, chatMetadata),
            newVisible: visibleNodes(newPath, chatMetadata),
        };
    };

    // First pass: remap sceneArcs and ledgerEntries so updated arc revisions are available for volumes.
    for (const target of affected) {
        if (target.sceneArcs?.length) {
            target.sceneArcs = target.sceneArcs.map(arc => {
                const { oldVisible, newVisible } = buildVisiblePair(target, arc.time.swipeId);
                return remapArcOnPath(arc, oldVisible, newVisible, oldId, newId) ?? arc;
            });
        }
        if (target.ledgerEntries?.length) {
            target.ledgerEntries = target.ledgerEntries.map(entry => {
                const { oldVisible, newVisible } = buildVisiblePair(target, entry.swipeId);
                return remapEntryOnPath(entry, oldVisible, newVisible, oldId, newId) ?? entry;
            });
        }
    }

    // Second pass: remap volume signatures if any covered arc revision changed.
    const newArcMap = new Map<string, SceneArc>();
    for (const node of messages) for (const arc of node.sceneArcs ?? []) newArcMap.set(arc.id, arc);

    for (const target of affected) {
        if (!target.volumes?.length) continue;
        target.volumes = target.volumes.flatMap(volume => {
            const { oldVisible, newVisible } = buildVisiblePair(target, volume.swipeId);
            const pathOldEntries = oldVisible.flatMap(node => node.ledgerEntries ?? []);
            const pathNewEntries = newVisible.flatMap(node => node.ledgerEntries ?? []);
            return remapVolumesForNode(
                [volume], oldVisible, newVisible, oldId, newId,
                oldArcMap, newArcMap, pathOldEntries, pathNewEntries,
            );
        });
    }
}
