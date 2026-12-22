// Fix hints in a framework's own terms. Only where the framework changes the fix:
// anything not here gets the general hint.
import type { LockEntry } from "../lock/entries.js";

type Hint = (e: LockEntry, why: string) => string | undefined;

const fastapi: Hint = (e, why) => {
  if (e.pass.startsWith("broken_token")) {
    return 'Decode with jwt.decode(token, SECRET, algorithms=["HS256"]) in your current_user dependency, never with verify_signature off, and load the role from the database, not the token.';
  }
  if ((e.stuck ?? []).length) {
    return `Give ${e.action} its own Pydantic model without ${e.stuck!.join(", ")}, and set model_config = ConfigDict(extra="forbid") so extra fields are refused.`;
  }
  if (/credentials/.test(why)) return "In CORSMiddleware, list allow_origins one by one. Never use a wildcard or allow_origin_regex together with allow_credentials=True.";
  if (/only .* may use it/.test(why)) return "Add the role dependency to this route, like Depends(require_admin), or to its APIRouter's dependencies.";
  if (/another organisation/.test(why)) return "Filter every query by the signed-in user's org_id inside a shared dependency, for staff and admins too.";
  if (/signed out can write/.test(why)) return "Add Depends(current_user) to this route, or to its APIRouter's dependencies.";
  if (/another account's record/.test(why)) {
    return "Load the record in a dependency that raises HTTPException(404) unless it belongs to current_user (or the role may act on others' records), and use it on every route for that record.";
  }
  if (/private field/.test(why)) return `Set a response_model (or return type) on ${e.action} without ${e.exposed?.join(", ") || "the private field"}, so FastAPI leaves it out of the answer.`;
  if (/chatty error/.test(why)) return "Add an exception handler that logs the details and returns a short message, and run without debug.";
  return undefined;
};

const django: Hint = (e, why) => {
  if ((e.stuck ?? []).length) return `List the fields ${e.action}'s form or serializer may set (fields = [...], never __all__) without ${e.stuck!.join(", ")}, and set ${e.stuck!.length > 1 ? "those" : "it"} in the view, not from the request.`;
  if (/credentials/.test(why)) return "In django-cors-headers, list CORS_ALLOWED_ORIGINS one by one. Never CORS_ALLOW_ALL_ORIGINS with CORS_ALLOW_CREDENTIALS.";
  if (/only .* may use it/.test(why)) return "Check the group in the view, for example with @user_passes_test or UserPassesTestMixin, before doing anything.";
  if (/signed out can write/.test(why)) return "Add @login_required (or LoginRequiredMixin) to this view.";
  if (/another account's record/.test(why)) {
    return "Look the record up with the owner in the query, like get_object_or_404(Booking, pk=pk, owner=request.user), unless the role may act on others' records.";
  }
  if (/another organisation/.test(why)) return "Filter every queryset by request.user's organisation, for staff and admins too.";
  if (/private field/.test(why)) return `Build ${e.action}'s answer from the fields you mean to share, without ${e.exposed?.join(", ") || "the private field"}, never from model_to_dict or a serializer with fields = '__all__'.`;
  if (/chatty error/.test(why)) return "Run with DEBUG = False so errors don't show tracebacks and settings.";
  return undefined;
};

const supabase: Hint = (e, why) => {
  const table = /\/rest\/v1\/([^/?]+)/.exec(e.action)?.[1];
  if ((e.stuck ?? []).length) {
    return `Users can change ${e.stuck!.join(", ")} on their own row. Take that column out of their reach: revoke update (${e.stuck!.join(", ")}) on ${table ?? "the table"} from authenticated, or a with check that keeps it as it was.`;
  }
  if (e.pass === "storage") return "Check the folder in the storage policy too, like (storage.foldername(name))[1] = auth.uid()::text, not only the bucket.";
  if (e.pass === "edge_function") return "Read with the caller's own token (a client made with their Authorization header) instead of the service role key, or check the record's owner first.";
  if (e.pass === "rls" && e.role === "anonymous") return `Turn on row-level security (alter table ${table ?? "<table>"} enable row level security) and add policies for signed-in owners only.`;
  if (e.pass === "rls" && /another account's|data back/.test(why)) {
    return `Compare the owner with the caller in this table's ${e.action.split(" ")[0] === "GET" ? "select" : e.action.split(" ")[0] === "DELETE" ? "delete" : e.action.split(" ")[0] === "POST" ? "insert" : "update"} policy, like using (user_id = (select auth.uid())), unless the role may act on others' rows.`;
  }
  return undefined;
};

const BY_FRAMEWORK: Record<string, Hint> = { fastapi, django, supabase };

export function frameworkHint(framework: string | undefined, e: LockEntry, why: string): string | undefined {
  return framework ? BY_FRAMEWORK[framework]?.(e, why) : undefined;
}
