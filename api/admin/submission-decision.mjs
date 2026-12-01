// Explicit route for Vercel; authentication and CSRF are enforced by the shared handler.
export { default } from './[...path].mjs';
export const config = Object.freeze({ api: Object.freeze({ bodyParser: false }) });
