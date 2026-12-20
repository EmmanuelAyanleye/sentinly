import { app } from "./app.js";
import { ensure } from "./db.js";

ensure();
const port = Number(process.env.PORT ?? 3000);
app.listen(port, "127.0.0.1", () => {
  console.log(`Demo app (Express) listening on http://127.0.0.1:${port}`);
});
