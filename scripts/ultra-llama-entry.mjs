// Test bundle entry: the ultra module together with the llama singleton it talks to, in one
// bundle, so a check can replace the stream and drive forcedSample without a server.
export * from '../src/main/ultra/index.ts'
export { llama } from '../src/main/runtime/llama.ts'
