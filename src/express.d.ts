import type { AccessContext } from "./auth.js";

declare global {
  namespace Express {
    interface Request {
      auth?: AccessContext;
    }
  }
}

export {};
