/** Minimal in-memory stand-in for the Mongo collection methods the registry uses. */
import { ObjectId } from "mongodb";

type Doc = Record<string, any>;

function toCmp(v: unknown): unknown {
  if (v instanceof Date) return v.getTime();
  if (v && typeof v === "object" && (v as object).constructor?.name === "ObjectId") return "oid:" + String(v);
  return v;
}
function matches(doc: Doc, filter: Doc): boolean {
  return Object.entries(filter).every(([k, cond]) => {
    const val = doc[k];
    if (cond && typeof cond === "object" && !(cond instanceof Date) && !Array.isArray(cond) && (cond as object).constructor?.name !== "ObjectId") {
      return Object.entries(cond).every(([op, arg]) => {
        const a = toCmp(val) as any;
        const b = toCmp(arg) as any;
        switch (op) {
          case "$ne": return a !== b;
          case "$gt": return a > b;
          case "$gte": return a >= b;
          case "$lt": return a < b;
          case "$lte": return a <= b;
          case "$in": return (arg as unknown[]).some((x) => toCmp(x) === a);
          default: throw new Error("unsupported op " + op);
        }
      });
    }
    return toCmp(val) === toCmp(cond);
  });
}

let seq = 0;
export function fakeCollection() {
  const docs: Doc[] = [];
  const col = {
    docs,
    async createIndex() { return "ok"; },
    async insertOne(d: Doc) {
      if (d.sidHash && docs.some((x) => x.sidHash === d.sidHash)) throw new Error("dup");
      if (d.nameKey && docs.some((x) => x.ownerUserId === d.ownerUserId && x.nameKey === d.nameKey)) {
        throw Object.assign(new Error("dup"), { code: 11000 });
      }
      if (d.dedupeKey && docs.some((x) => x.userId === d.userId && x.dedupeKey === d.dedupeKey)) {
        throw Object.assign(new Error("dup"), { code: 11000 });
      }
      const doc = { _id: new ObjectId((++seq).toString(16).padStart(24, "0")), ...d };
      docs.push(doc);
      return { insertedId: doc._id };
    },
    async findOne(filter: Doc) {
      const d = docs.find((x) => matches(x, filter));
      return d ? { ...d } : null;
    },
    find(filter: Doc) {
      let out = docs.filter((x) => matches(x, filter)).map((d) => ({ ...d }));
      const cursor = {
        sort(spec: Doc) {
          const [[k, dir]] = Object.entries(spec);
          out = out.sort((a, b) => ((toCmp(a[k]) as any) - (toCmp(b[k]) as any)) * (dir as number));
          return cursor;
        },
        limit(n: number) { out = out.slice(0, n); return cursor; },
        async toArray() { return out; },
      };
      return cursor;
    },
    async updateOne(filter: Doc, update: Doc, opts: Doc = {}) {
      let d: Doc | undefined = docs.find((x) => matches(x, filter));
      if (!d && opts.upsert) {
        const base: Doc = {};
        for (const [k, v] of Object.entries(filter)) if (typeof v !== "object") base[k] = v;
        const created: Doc = { _id: filter._id ?? ++seq, ...base, ...(update.$setOnInsert || {}) };
        for (const [k, v] of Object.entries(update.$set || {})) created[k] = v;
        docs.push(created);
        d = created;
      }
      if (!d) return { matchedCount: 0, modifiedCount: 0 };
      Object.assign(d as Doc, update.$set || {});
      for (const [k, v] of Object.entries(update.$inc || {})) (d as Doc)[k] = ((d as Doc)[k] || 0) + (v as number);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async deleteOne(filter: Doc) {
      const i = docs.findIndex((x) => matches(x, filter));
      if (i >= 0) docs.splice(i, 1);
      return { deletedCount: i >= 0 ? 1 : 0 };
    },
    async deleteMany(filter: Doc) {
      let n = 0;
      for (let i = docs.length - 1; i >= 0; i--) if (matches(docs[i], filter)) { docs.splice(i, 1); n++; }
      return { deletedCount: n };
    },
    async updateMany(filter: Doc, update: Doc) {
      let n = 0;
      for (const d of docs) if (matches(d, filter)) { Object.assign(d, update.$set || {}); n++; }
      return { matchedCount: n, modifiedCount: n };
    },
  };
  return col as any;
}
