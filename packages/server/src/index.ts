/**
 * @asksafe/server — REST API for AskSafe: ask questions, browse history and download reports over HTTP,
 * with the caller's identity taken from a trusted source (OS user, SSO proxy header or signed JWT).
 */
export { startServer, type RunningServer, type ServerOptions } from "./server.js";
export { resolveIdentity, verifyJwt, IdentityError, type IdentityOption } from "./identity.js";
