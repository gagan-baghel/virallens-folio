import app from "./app.ts";
import { cloud } from "./store.ts";

if (!cloud)
  throw Error(
    "Folio requires the connected Supabase PostgreSQL instance on Vercel.",
  );
export default app;
