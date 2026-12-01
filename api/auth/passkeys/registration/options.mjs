// Explicit nested route: Vercel's file routing must reach the shared auth handler.
export { default } from '../../[...path].mjs';
export const config = Object.freeze({ api: Object.freeze({ bodyParser: false }) });
