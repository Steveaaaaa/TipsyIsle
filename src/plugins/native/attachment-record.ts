import type { Json, MessageRef, ReplyMediaItem } from '../../../packages/plugin-sdk/index.js';
import type { InstalledPlugin } from './catalog';
import type { ChatMessageNode } from '../../types';
import { LUMINA_PLUGIN_ID } from './lumina-profile';

export interface AttachmentRecord {owner:string; version:number; revision:string; value:Json; continuation?:Json; slots:ReplyMediaItem[]; recovery?:string}
export function attachmentProviders(plugins:InstalledPlugin[]){
    return plugins.filter(plugin=>{const spec=plugin.manifest.replyAttachment;
        return spec ? plugin.settings[spec.modeSetting]===spec.modeValue && (!spec.enabledSetting || plugin.settings[spec.enabledSetting]!==false)
            : plugin.manifest.id===LUMINA_PLUGIN_ID && plugin.settings.director_mode==='inline' && plugin.settings.enabled!==false;});
}
export function attachmentRecord(node:ChatMessageNode,ref:MessageRef,plugin:InstalledPlugin){
    const record=node.nativeAttachments?.[ref.swipeId]?.[plugin.manifest.id];
    return record && plugin.manifest.replyAttachment && record.owner===plugin.fingerprint && record.revision===ref.revision && record.version===plugin.manifest.replyAttachment.version && Array.isArray(record.slots) ? record : undefined;
}
export function previousAttachment(node:ChatMessageNode,ref:MessageRef,plugin:InstalledPlugin):Json|null {
    const current=attachmentRecord(node,ref,plugin);
    if(current)return current.continuation??null;
    if(plugin.manifest.id!==LUMINA_PLUGIN_ID)return null;
    const legacy=node.luminaDirections?.[ref.swipeId];
    return legacy?.owner===plugin.fingerprint && legacy.plan.revision===ref.revision ? {cast:legacy.cast,scheduledFloor:legacy.scheduledFloor} as unknown as Json : null;
}
