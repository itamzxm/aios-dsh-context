import { createHash } from 'node:crypto';
import { official } from '../host.js';
import { previewToolOutput, requestProjectionRecord } from './long-tool-output.js';

import { applyDrain, isMeter, isSnapshot, latestSnapshots } from './epoch-drain.js';
import { applyWorkingHistory, planWorkingHistory } from './working-history.js';
import { isDeepStrictEqual } from 'node:util';
import { projectReceiptPresentation } from './receipt-presentation.js';
import { projectSessionNote } from './session-note.js';

export { requestProjectionRecord };

let dshSession;
let dshSessionError;
try {
    dshSession = await import('@deepseek-ai/dsh-session-store');
} catch {
    try {
        dshSession = await official('@deepseek-ai/dsh-session-store');
    } catch (error) {
        dshSessionError = error;
    }
}

// RC3 exposes message derivation in dsh-session and keeps the header fold private.
let deriveEventMessage = dshSession?.deriveEventMessage;
if (dshSession && !deriveEventMessage) {
    try { ({ deriveEventMessage } = await import('@deepseek-ai/dsh-session')); }
    catch { ({ deriveEventMessage } = await official('@deepseek-ai/dsh-session')); }
}
function requireDshSession() {
    if (!dshSession) {
        const detail = dshSessionError instanceof Error ? dshSessionError.message : String(dshSessionError ?? 'module not found');
        throw new Error(`aios-dsh-context/request-audit requires @deepseek-ai/dsh-session-store: ${detail}`);
    }
    return dshSession;
}

/** Append the decision before the Agent Loop hands this attempt to its transport.
 * @param session - session owning the request and its admitted history
 * @param decision - per-attempt metadata for a request with omitted snapshots
 */
export function writeRequestProjection(session, decision) {
    const { appendPluginRecord } = requireDshSession();
    appendPluginRecord(session, requestProjectionRecord, decision);
}
export function describeReceiptPresentation(original, presented) {
    return presented?.flatMap((message, index) => message === original[index] ? [] : [{ id: message.id,
        sha256: createHash('sha256').update(JSON.stringify(message.content), 'utf8').digest('hex') }]) ?? [];
}

export function validFolds(entries) {
    return Array.isArray(entries) && entries.length > 0
        && entries.every(item => typeof item?.id === 'string' && item.id && (item.text === null || typeof item.text === 'string'))
        && new Set(entries.map(item => item.id)).size === entries.length;
}

export function decisionOf(event) {
    if (event?.ignorable !== true || event.type !== requestProjectionRecord) return;
    const raw = event.data;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
        throw new Error('Malformed request projection');
    const value = raw;
    if (![1, 2, 3, 4].includes(value.version))
        throw new Error('Unsupported request projection version');
    const { turn, step, attempt, omittedMessageIds } = value;
    if (typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 0
        || typeof step !== 'number' || !Number.isSafeInteger(step) || step < 0
        || typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || attempt < 0
        || !Array.isArray(omittedMessageIds) || value.version === 1 && omittedMessageIds.length === 0
        || omittedMessageIds.some(id => typeof id !== 'string' || id.length === 0)
        || new Set(omittedMessageIds).size !== omittedMessageIds.length) {
        throw new Error('Malformed request projection identity or omitted messages');
    }
    if (value.version === 1) return { version: 1, turn, step, attempt, omittedMessageIds };
    const { toolResultPreviews = [] } = value;
    if (!Array.isArray(toolResultPreviews) || value.version === 2 && toolResultPreviews.length === 0
        || toolResultPreviews.some(item => typeof item?.id !== 'string' || !item.id
            || !Number.isSafeInteger(item.seq) || item.seq < 0)
        || new Set(toolResultPreviews.map(item => item.id)).size !== toolResultPreviews.length) {
        throw new Error('Malformed tool output preview records');
    }
    if (value.version === 2) return { version: 2, turn, step, attempt, omittedMessageIds, toolResultPreviews };
    const { drainEpoch, foldedMessages, workingReceipts, receiptPresentations } = value;
    if (value.version === 3 || drainEpoch !== undefined || foldedMessages !== undefined) {
        if (!drainEpoch || ![drainEpoch.turn, drainEpoch.step, drainEpoch.number].every(n => Number.isSafeInteger(n) && n > 0)
            || drainEpoch.turn > turn || drainEpoch.turn === turn && drainEpoch.step > step || drainEpoch.number > 2
            || !validFolds(foldedMessages)) throw new Error('Malformed Epoch Drain record');
    }
    const receiptProjection = {};
    if (value.version === 4) {
        const { sessionNote } = value;
        if (sessionNote !== undefined) {
            if (typeof sessionNote?.owner !== 'string' || !sessionNote.owner || !/^[a-f0-9]{64}$/.test(sessionNote.sha256)) throw new Error('Malformed session note record');
            receiptProjection.sessionNote = sessionNote;
        }
        if (!sessionNote && workingReceipts === undefined && receiptPresentations === undefined) throw new Error('Missing tool receipt decisions');
        if (workingReceipts !== undefined && !validFolds(workingReceipts)) throw new Error('Malformed working history record');
        if (receiptPresentations !== undefined && (!Array.isArray(receiptPresentations) || !receiptPresentations.length
            || receiptPresentations.some(item => typeof item?.id !== 'string' || !item.id || !/^[\da-f]{64}$/.test(item.sha256))
            || new Set(receiptPresentations.map(item => item.id)).size !== receiptPresentations.length)) throw new Error('Malformed receipt presentation record');
        if (workingReceipts) receiptProjection.workingReceipts = workingReceipts;
        if (receiptPresentations) receiptProjection.receiptPresentations = receiptPresentations;
    }
    return { version: value.version, turn, step, attempt, omittedMessageIds, toolResultPreviews,
        ...(drainEpoch ? { drainEpoch, foldedMessages } : {}), ...receiptProjection };
}
/** Rebuild one recorded request at the Agent Loop handoff using the canonical DSH folds.
 * @param events - native exported events in contiguous sequence order, excluding the JSONL header
 * @param seq - sequence of the projection decision for the attempt
 * @param projections - original DSH interpreters required by any committed message projections
 * @param captureBase - observe the same pre-projection messages for usage calibration
 * @returns the original header, admitted view minus the witnessed runtime snapshots, and decision
 */
export function reconstructProjectedRequest(events, seq, projections = [], captureBase) {
    const { canonicalHeader, foldRequestHeader, foldSurface } = requireDshSession();
    const event = events[seq];
    if (event?.seq !== seq)
        throw new Error('Missing projection sequence in the original session log');
    const decision = decisionOf(event);
    if (!decision)
        throw new Error('No projection decision at this sequence');
    const prefix = events.slice(0, seq);
    const start = prefix.findLast(previous => previous.type === 'step/start');
    if (start?.type !== 'step/start' || start.data.turn !== decision.turn || start.data.step !== decision.step) {
        throw new Error('Request projection does not belong to its logged step');
    }
    for (const candidate of prefix.slice(start.seq + 1)) {
        const previous = decisionOf(candidate);
        if (previous && previous.attempt >= decision.attempt)
            throw new Error('Repeated or out-of-order projected request attempt');
    }
    const latestHeader = prefix.findLast(item => item.type === 'request/header');
    const header = foldRequestHeader ? foldRequestHeader(prefix) : latestHeader && canonicalHeader(latestHeader.data.header);
    if (!header)
        throw new Error('Missing native request header');
    const surface = foldSurface(prefix, projections);
    const surfaceNodes = new Set(surface.nodes);
    const messages = surface.nodes.flatMap(node => {
        const source = prefix[node];
        const message = source && deriveEventMessage(source, surface.projectedMessages);
        return message ? [message] : [];
    });
    captureBase?.(messages);
    const latest = latestSnapshots(messages);
    const omitted = new Set(decision.omittedMessageIds);
    const output = messages.filter(message => {
        if (!omitted.has(message.id))
            return true;
        if (!(isSnapshot(message) || isMeter(message)) || message === latest.get(message.source.kind)) {
            throw new Error('Projection references a protected or unrelated message');
        }
        omitted.delete(message.id);
        return false;
    });
    if (omitted.size > 0)
        throw new Error('Projection refers to messages missing from the original surface');
    const previews = new Map(decision.toolResultPreviews?.map(item => [item.id, item.seq]));
    const projected = output.map(message => {
        const seq = previews.get(message.id);
        if (seq === undefined) return message;
        const source = prefix[seq];
        if (!surfaceNodes.has(seq) || source?.type !== 'tool/result' || source.data.message.id !== message.id) {
            throw new Error('Tool preview refers to an unrelated or replaced result');
        }
        const preview = previewToolOutput(message, seq);
        if (!preview) throw new Error('Tool event cannot be reconstructed as a preview');
        previews.delete(message.id);
        return preview;
    });
    if (previews.size) throw new Error('Tool previews refer to messages missing from the original surface');
    const folded = new Map(decision.foldedMessages?.map(entry => [entry.id, entry]));
    for (const message of projected) {
        const entry = folded.get(message.id);
        if (!entry) continue;
        if (entry.text === null ? !(isSnapshot(message) || isMeter(message)) || message === latest.get(message.source.kind) : message.role !== 'tool' || message.isError) {
            throw new Error('Drain references a protected or unrelated message');
        }
    }
    const working = decision.workingReceipts ?? [];
    const validToolIds = new Set(projected.filter(message => message.role === 'tool' && !message.isError).map(message => message.id));
    // V3 tool folds recorded only id/text. Bind them to the original editor batch,
    // and never accept that shorter format for a V4 edit.
    const edit = working.length > 0 && prefix.findLast(e => e.ignorable && e.type === 'plugin:aios-dsh-context/working-history'
        && [3, 4].includes(e.data?.version));
    const owner = working.find(entry => entry.owner)?.owner ?? edit?.data?.owner;
    const session = { header: { id: owner }, surface, seq: prefix.length, eventAt: index => prefix[index] };
    if (working.some(entry => !entry.owner && (!validToolIds.has(entry.id) || Object.keys(entry).some(key => !['id', 'text'].includes(key)))))
        throw new Error('Unverified working history decision');
    if (owner && working.length) {
        const expected = planWorkingHistory(session, projected, new Set(), { base: output });
        const legacy = edit?.data.version === 3 && expected.map(entry => validToolIds.has(entry.id)
            ? { id: entry.id, text: entry.text } : entry);
        if (!isDeepStrictEqual(working, expected) && !isDeepStrictEqual(working, legacy))
            throw new Error('Working history references a protected or unrelated message');
    }
    const workingMessages = applyWorkingHistory(applyDrain(projected, folded), projected, working, session);
    function finish(messages) {
        if (!decision.sessionNote) return { header, messages, decision };
        const session = { header: { id: decision.sessionNote.owner }, seq: prefix.length, eventAt: index => prefix[index] };
        const result = projectSessionNote(session, messages);
        if (result.sessionNote?.sha256 !== decision.sessionNote.sha256) throw new Error('Session note differs from the recorded attempt');
        return { header, messages: result.messages, decision };
    }
    if (!decision.receiptPresentations) return finish(workingMessages);
    const prefixSession = { seq: prefix.length, eventAt: index => prefix[index] };
    const presented = projectReceiptPresentation(prefixSession, workingMessages);
    const applied = describeReceiptPresentation(workingMessages, presented);
    if (JSON.stringify(applied) !== JSON.stringify(decision.receiptPresentations)) throw new Error('Receipt presentation differs from the recorded attempt');
    return finish(presented);
}
