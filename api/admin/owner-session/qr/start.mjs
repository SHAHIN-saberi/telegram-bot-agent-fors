// Explicit nested route for Vercel: plain (non-Next) catch-alls match only one
// segment, so multi-segment paths must hit an explicit function file.
// Authentication and CSRF are enforced by the shared handler.
export { default } from '../../[...path].mjs';
export const config = Object.freeze({ api: Object.freeze({ bodyParser: false }) });
