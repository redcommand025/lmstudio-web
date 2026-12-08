// Realtime, Storage and Functions are not used by LMStudio-Web; these stand-ins keep supabase-js happy without their code.
const no = (what) => () => { throw new Error(`Supabase ${what} isn't included in LMStudio-Web's slim build`); };
export class RealtimeClient { constructor() { this.channels = []; } setAuth() { return Promise.resolve(); } channel = no("Realtime"); getChannels() { return []; } removeChannel() { return Promise.resolve("ok"); } removeAllChannels() { return Promise.resolve([]); } connect() {} disconnect() {} }
export class StorageClient { from = no("Storage"); listBuckets = no("Storage"); }
export class StorageApiError extends Error {}
export class FunctionsClient { invoke = no("Functions"); setAuth() {} }
export class FunctionsError extends Error {} export class FunctionsFetchError extends Error {} export class FunctionsHttpError extends Error {} export class FunctionsRelayError extends Error {}
export const FunctionRegion = {};
export const REALTIME_LISTEN_TYPES = {}, REALTIME_POSTGRES_CHANGES_LISTEN_EVENT = {}, REALTIME_PRESENCE_LISTEN_EVENTS = {}, REALTIME_SUBSCRIBE_STATES = {}, REALTIME_CHANNEL_STATES = {};
export class RealtimeChannel {} export class RealtimePresence {}
