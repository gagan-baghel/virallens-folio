export type Provider = "local" | "gemini";
export type Failure =
  | "missing-key"
  | "invalid-key"
  | "model-unavailable"
  | "rate-limit"
  | "timeout"
  | "upstream-error"
  | "unverified";
export type Finding = { text: string; passageIds: number[] };
export type Reply = {
  findings: Finding[];
  missing: boolean;
  retrieval: "found" | "insufficient";
  generation: {
    requestedProvider: Provider;
    provider: Provider;
    status: "generated" | "extractive" | "fallback" | "insufficient";
    fallbackReason?: Failure;
  };
};
