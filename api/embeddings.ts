import { readFile } from "node:fs/promises";
import { Tokenizer } from "@huggingface/tokenizers";
import { InferenceSession, Tensor } from "onnxruntime-node";

const model = new URL("./models/model_quantized.onnx", import.meta.url);
const tokenizerData = new URL("./models/tokenizer.json", import.meta.url);
const tokenizerConfig = new URL(
  "./models/tokenizer_config.json",
  import.meta.url,
);
let loaded:
  | Promise<{ session: InferenceSession; tokenizer: Tokenizer }>
  | undefined;
let retryAt = 0;

async function loadModel() {
  const [definition, configuration, weights] = await Promise.all([
    readFile(tokenizerData, "utf8"),
    readFile(tokenizerConfig, "utf8"),
    readFile(model),
  ]);
  const session = await InferenceSession.create(new Uint8Array(weights), {
    executionProviders: ["cpu"],
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
  });
  return {
    session,
    tokenizer: new Tokenizer(JSON.parse(definition), JSON.parse(configuration)),
  };
}

// Quantized MiniLM runs in the function process. It uses no credentials or network.
export async function embeddings(
  texts: string[],
  signal?: AbortSignal,
): Promise<(number[] | null)[]> {
  if (!texts.length || Date.now() < retryAt) return texts.map(() => null);
  try {
    loaded ??= loadModel();
    const { session, tokenizer } = await loaded;
    const vectors: number[][] = [];
    for (const text of texts) {
      signal?.throwIfAborted();
      const { ids } = tokenizer.encode(text.slice(0, 1400));
      const tokens =
        ids.length > 256 ? [...ids.slice(0, 255), ids[ids.length - 1]] : ids;
      const shape = [1, tokens.length];
      const result = await session.run({
        input_ids: new Tensor(
          "int64",
          BigInt64Array.from(tokens, BigInt),
          shape,
        ),
        attention_mask: new Tensor(
          "int64",
          BigInt64Array.from(tokens, () => 1n),
          shape,
        ),
        token_type_ids: new Tensor(
          "int64",
          new BigInt64Array(tokens.length),
          shape,
        ),
      });
      const features = result.last_hidden_state.data as Float32Array;
      const pooled = Array<number>(384).fill(0);
      for (let i = 0; i < features.length; i++) pooled[i % 384] += features[i];
      const norm = Math.hypot(...pooled);
      if (!norm || !Number.isFinite(norm)) throw Error("Empty embedding");
      vectors.push(pooled.map((element) => element / norm));
    }
    return vectors;
  } catch {
    signal?.throwIfAborted();
    loaded = undefined;
    retryAt = Date.now() + 60_000;
    console.warn(JSON.stringify({ event: "embedding.full_text_fallback" }));
    return texts.map(() => null);
  }
}
