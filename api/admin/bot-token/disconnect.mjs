// Explicit nested route for the same authenticated admin handler.
export { default } from '../[...path].mjs';
export const config = Object.freeze({ api: Object.freeze({ bodyParser: false }) });
