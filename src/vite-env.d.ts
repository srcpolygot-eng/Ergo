/// <reference types="vite/client" />
declare global {
  interface Window {
    puter?: {
      auth: { isSignedIn: () => Promise<boolean>; signIn: () => Promise<unknown>; signOut?: () => Promise<void> };
      ai: { chat: (prompt: any, options?: any) => Promise<any> | AsyncIterable<any> };
    };
  }
}
export {};