/** Liveness: the process answers. Says nothing about the database. */
export default () =>
  new Response("ok\n", { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
