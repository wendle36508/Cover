// A practice copy of everything outside Cover's server functions, on this computer only:
//   * Supabase's database web service (just the requests Cover makes), over the real migrations in PGlite
//   * Supabase's sign-in service (a token is simply "user:<id>")
//   * Stripe, when a run sets state.stripe (tests/support/practice-stripe.js)
//   * Resend, which keeps every "email" in memory and remembers idempotency keys like the real one
// Real function code can run against it with nothing live touched and no email able to leave.

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

import { runAs } from "./database.js";

const OPS = { eq: "=", neq: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=" };
const quoted = (name) => `"${name.replaceAll('"', "")}"`;

/** PostgREST's "id=eq.5" filters as SQL. */
function whereSql(params, values) {
  const parts = [];
  const place = (v) => `$${values.push(v)}`;
  const skip = new Set(["select", "order", "limit", "on_conflict", "columns", "offset"]);
  for (const [column, raw] of params) {
    if (skip.has(column)) continue;
    const negate = raw.startsWith("not.");
    const [op, ...rest] = raw.slice(negate ? 4 : 0).split(".");
    const value = rest.join(".");
    let sql;
    if (op === "in") {
      const list = value.slice(1, -1).split(",").filter(Boolean).map((v) => v.replace(/^"|"$/g, ""));
      sql = list.length ? `${quoted(column)}::text in (${list.map(place).join(", ")})` : "false";
    } else if (op === "is") sql = `${quoted(column)} is ${["null", "true", "false"].includes(value) ? value : "null"}`;
    else if (OPS[op]) sql = `${quoted(column)} ${OPS[op]} ${place(value === "true" ? true : value === "false" ? false : value)}`; // PGlite wants real booleans
    else throw new Error(`Practice server doesn't know the filter ${raw}`);
    parts.push(negate ? `not (${sql})` : sql);
  }
  return parts.length ? ` where ${parts.join(" and ")}` : "";
}

const columnsSql = (select) => (!select || select === "*" ? "*" : select.split(",").map((c) => quoted(c.trim())).join(", "));
const toParam = (v) => (v !== null && typeof v === "object" ? JSON.stringify(v) : v);

export async function startPracticeServer(db) {
  const state = { stripe: null, emails: [], keys: new Map(), resendCalls: 0, resendTrouble: () => null, longestUrl: 0 };
  let line = Promise.resolve(); // one database connection, so requests take turns
  const inTurn = (work) => (line = line.then(work, work));

  async function rest(request, url, body) {
    const token = (request.headers.authorization ?? "").replace("Bearer ", "");
    const user = token.startsWith("user:") ? token.slice(5) : null;
    const role = token === "service-key" ? "service_role" : user ? "authenticated" : "anon";
    const run = (sql, values) => runAs(db, role, user, sql, values);
    const name = url.pathname.replace("/rest/v1/", "");
    if (name.startsWith("rpc/")) {
      const fn = name.slice(4);
      const args = Object.entries(body ?? {});
      const { rows } = await run(`select * from public.${quoted(fn)}(${args.map(([k], i) => `${quoted(k)} => $${i + 1}`).join(", ")})`, args.map(([, v]) => toParam(v)));
      const kind = (await db.query("select p.proretset as many, t.typtype as type from pg_proc p join pg_type t on t.oid = p.prorettype where p.proname = $1", [fn])).rows[0];
      return { body: kind.many || kind.type === "c" ? rows : rows[0]?.[fn] ?? null };
    }
    const table = `public.${quoted(name)}`;
    const values = [];
    const prefer = request.headers.prefer ?? "";
    const wantRows = request.method === "GET" || prefer.includes("return=representation");
    const returning = wantRows ? ` returning ${columnsSql(url.searchParams.get("select"))}` : "";
    if (request.method === "HEAD") {
      const { rows } = await run(`select count(*)::int as n from ${table}${whereSql(url.searchParams, values)}`, values);
      return { body: null, count: rows[0].n };
    }
    if (request.method === "GET") {
      const order = (url.searchParams.get("order") ?? "").split(",").filter(Boolean).map((o) => {
        const [column, direction] = o.split(".");
        return `${quoted(column)} ${direction === "desc" ? "desc" : "asc"}`;
      });
      const where = whereSql(url.searchParams, values);
      const limit = url.searchParams.get("limit");
      return { body: (await run(`select ${columnsSql(url.searchParams.get("select"))} from ${table}${where}${order.length ? ` order by ${order.join(", ")}` : ""}${limit ? ` limit ${Number(limit)}` : ""}`, values)).rows };
    }
    if (request.method === "POST") {
      const rows = [body].flat();
      if (!rows.length) return { body: [] };
      const columns = [...new Set(rows.flatMap(Object.keys))];
      const tuples = rows.map((row) => `(${columns.map((c) => (row[c] === undefined ? "default" : `$${values.push(toParam(row[c]))}`)).join(", ")})`);
      const keys = (url.searchParams.get("on_conflict") ?? "").split(",").filter(Boolean).map(quoted);
      const target = keys.length ? ` (${keys.join(", ")})` : "";
      const conflict = prefer.includes("ignore-duplicates") ? ` on conflict${target} do nothing`
        : prefer.includes("merge-duplicates") ? ` on conflict (${keys.length ? keys.join(", ") : "nonprofit_id"}) do update set ${columns.map((c) => `${quoted(c)} = excluded.${quoted(c)}`).join(", ")}` : "";
      return { status: 201, body: (await run(columns.length ? `insert into ${table} (${columns.map(quoted).join(", ")}) values ${tuples.join(", ")}${conflict}${returning}` : `insert into ${table} default values${returning}`, values)).rows };
    }
    if (request.method === "PATCH") {
      const set = Object.entries(body).map(([c, v]) => `${quoted(c)} = $${values.push(toParam(v))}`).join(", ");
      return { body: (await run(`update ${table} set ${set}${whereSql(url.searchParams, values)}${returning}`, values)).rows };
    }
    return { body: (await run(`delete from ${table}${whereSql(url.searchParams, values)}${returning}`, values)).rows };
  }

  function resend(request, url, text) {
    state.resendCalls += 1;
    const trouble = state.resendTrouble(state.resendCalls);
    if (trouble) return trouble;
    const key = request.headers["idempotency-key"];
    const first = key && state.keys.get(key);
    if (first) return first.text === text ? { body: first.body } : { status: 409, body: { name: "invalid_idempotent_request" } };
    const messages = [JSON.parse(text)].flat();
    if (messages.some((m) => m.to[0].startsWith("refuse-me"))) return { status: 422, body: { name: "validation_error", message: "Invalid `to` field." } };
    const sent = messages.map((m) => {
      const id = randomUUID();
      state.emails.push({ id, ...m });
      return { id };
    });
    const body = url.pathname.endsWith("/batch") ? { data: sent } : sent[0];
    if (key) state.keys.set(key, { text, body });
    return { body };
  }

  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const url = new URL(request.url, "http://practice");
    state.longestUrl = Math.max(state.longestUrl, request.url.length);
    let result;
    try {
      if (url.pathname.startsWith("/stripe/") && state.stripe) result = await state.stripe.answer(request, url, text);
      else if (url.pathname.startsWith("/resend/")) result = resend(request, url, text);
      else if (url.pathname.startsWith("/auth/v1/admin/users/")) {
        const { rows } = await inTurn(() => db.query("select id, email from auth.users where id = $1", [url.pathname.split("/").pop()]));
        result = rows[0] ? { body: rows[0] } : { status: 404, body: { message: "User not found" } };
      } else result = await inTurn(() => rest(request, url, text ? JSON.parse(text) : null));
    } catch (error) {
      result = { status: 400, body: { message: error.message, code: error.code ?? "XX000" } };
    }
    if (result === "hang up") return request.socket.destroy();
    let { status = 200, body } = result;
    if ((request.headers.accept ?? "").includes("vnd.pgrst.object") && Array.isArray(body)) {
      if (body.length === 1) body = body[0];
      else { status = 406; body = { code: "PGRST116", message: "Not exactly one row", details: `The result contains ${body.length} rows` }; }
    }
    response.writeHead(status, { "Content-Type": "application/json", ...(result.count === undefined ? {} : { "Content-Range": `*/${result.count}` }) });
    response.end(request.method === "HEAD" || body === undefined ? "" : JSON.stringify(body));
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  return { state, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((done) => server.close(done)) };
}
