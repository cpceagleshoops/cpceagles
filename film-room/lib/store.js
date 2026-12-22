// Local clip library (chrome.storage.local "clips").
// All writes run in the service worker, one at a time, so the page, the panel and sync can't
// overwrite each other. Other contexts send { type: "store", op, args } to the worker.
import { uid } from "./util.js";

const K = "clips";
export const DEFAULTS = { lead: 4, tail: 8 };
const IN_SW = typeof ServiceWorkerGlobalScope !== "undefined" && self instanceof ServiceWorkerGlobalScope;

let chain = Promise.resolve();
const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
const read = async () => (await chrome.storage.local.get(K))[K] || {};

// --- write operations (run inside the worker) ---
export const ops = {
  async put(c) {
    const o = await read(); const now = Date.now(); const prev = o[c.id] || {};
    const fromNest = !!c.fromNest;
    const next = { ...prev, ...c, id: c.id || uid(), createdAt: prev.createdAt || c.createdAt || now, updatedAt: fromNest ? (c.updatedAt || now) : now };
    if (!fromNest) next.dirty = true;
    delete next.fromNest;
    o[next.id] = next;
    await chrome.storage.local.set({ [K]: o });
    return next;
  },
  async create(c) { return ops.put({ ...c, id: c.id || uid() }); },
  async patch(id, p) { const o = await read(); if (!o[id]) return null; return ops.put({ ...p, id }); },
  async merge(list) { // sync results: plain field merges, no dirty flag
    const o = await read();
    for (const c of list) {
      if (c._ifUpdatedAt && o[c.id] && o[c.id].updatedAt !== c._ifUpdatedAt) { // edited during the push: keep it dirty
        const { dirty, _ifUpdatedAt, ...rest } = c; o[c.id] = { ...o[c.id], nest: rest.nest || o[c.id].nest }; continue;
      }
      if (c._ifClean && o[c.id] && o[c.id].dirty) continue; // pulled update vs. a local edit: local wins
      const { _ifUpdatedAt, _ifClean, ...rest } = c;
      o[c.id] = { ...(o[c.id] || {}), ...rest };
    }
    await chrome.storage.local.set({ [K]: o });
  },
  async remove(id) {
    const o = await read(); if (!o[id]) return;
    if (o[id].seen != null) o[id] = { ...o[id], deleted: true, dirty: true, updatedAt: Date.now() }; // in The Nest: the delete has to go there too
    else delete o[id];
    await chrome.storage.local.set({ [K]: o });
  },
  async restore(c) { const o = await read(); o[c.id] = { ...c, deleted: false, dirty: true, updatedAt: Date.now() }; await chrome.storage.local.set({ [K]: o }); },
  async purge(ids) { const o = await read(); ids.forEach((id) => delete o[id]); await chrome.storage.local.set({ [K]: o }); await chrome.storage.local.remove(ids.map((id) => "thumb:" + id)); },
};
export function runOp(op, args) { return serial(() => ops[op](...args)); }
const call = (op, ...args) => IN_SW ? runOp(op, args) : chrome.runtime.sendMessage({ type: "store", op, args }).then((r) => { if (r && r.ok) return r.value; throw new Error((r && r.error) || "Couldn't save"); });

export const putClip = (c) => call("put", c);
export const createClip = (c) => call("create", c);
export const patchClip = (id, p) => call("patch", id, p);
export const mergeClips = (list) => call("merge", list);
export const deleteClip = (id) => call("remove", id);
export const restoreClip = (c) => call("restore", c);
export const purge = (ids) => call("purge", ids);

// --- reads (any context) ---
export async function allClips() { return Object.values(await read()).filter((c) => !c.deleted); }
export async function settings() { return { ...DEFAULTS, ...((await chrome.storage.local.get("settings")).settings || {}) }; }
export async function setSettings(p) { const s = await settings(); await chrome.storage.local.set({ settings: { ...s, ...p } }); }
export async function thumb(id) { return (await chrome.storage.local.get("thumb:" + id))["thumb:" + id] || null; }
