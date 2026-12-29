// Routes whose work is done in other files: controllers, and express-validator's rules.
import { describe, expect, it } from "vitest";
import { followed, validatorSchema } from "../src/copy/follow.js";
import { fieldsFromHandler, valuesInCode } from "../src/copy/bodies.js";

const files = (o: Record<string, string>) => new Map(Object.entries(o));
const fields = (route: string, sources: Map<string, string>, file = "routes/auth.js") => followed(route, file, sources).flatMap((t) => fieldsFromHandler(t));

describe("a route whose handler is somewhere else", () => {
  const BODY = "{\n    try {\n      const { email, password } = req.body;\n      const s = `a ) } ${email}`; // it's }\n      return res.json(s);\n    } catch (e) { next(e); }\n  }";
  const other = "const { wrong } = req.body;";

  it.each([
    ["a class's method", "const auth = require('../controllers/auth');", `class Auth {\n  static async logout(req, res) { ${other} }\n  static async login(req, res) ${BODY}\n}\nmodule.exports = Auth;`, "auth.login"],
    ["an exported function", 'import * as auth from "../controllers/auth.js";', `export async function login(req, res) ${BODY}\nexport function logout(req) { ${other} }`, "auth.login"],
    ["a constant", 'import { login } from "../controllers/auth.js";', `export const login = async (req, res) => ${BODY};\nexport const logout = (req) => { ${other} };`, "login"],
    ["one under another name", "const { login: signIn } = require('../controllers/auth');", `exports.login = async function (req, res) ${BODY};\nexports.logout = (req) => { ${other} };`, "signIn"],
    ["one in an object", "const auth = require('../controllers/auth');", `module.exports = {\n  logout: (req) => { ${other} },\n  login: async (req, res) => ${BODY},\n};`, "auth.login"],
    ["one that's wrapped where it's used", "const auth = require('../controllers/auth');", `exports.login = catchAsync(async (req, res) => ${BODY});\nexports.logout = catchAsync((req) => { ${other} });`, "wrap(auth.login)"],
  ])("is read: %s", (_, first, controller, name) => {
    const route = `router.post("/login", limiter, ${name});`;
    expect(fields(route, files({ "routes/auth.js": `${first}\n${route}`, "controllers/auth.js": controller, "controllers/other.js": `exports.login = (req) => { ${other} };` }))).toEqual(["email", "password"]);
  });

  it("isn't guessed at when the file isn't one of the project's", () => {
    const route = 'router.post("/login", passport.login);';
    expect(fields(route, files({ "routes/auth.js": `const passport = require("passport");\n${route}`, "controllers/auth.js": `exports.login = (req) => { ${other} };` }))).toEqual([]);
    // What's inside an inline handler speaks for itself.
    const inline = 'router.post("/login", (req, res) => { auth.login(req); });';
    expect(followed(inline, "routes/auth.js", files({ "routes/auth.js": `const auth = require("../controllers/auth");\n${inline}`, "controllers/auth.js": `exports.login = (req) => { ${other} };` }))).toEqual([]);
  });
});

describe("express-validator's rules", () => {
  it("say what each field has to be", () => {
    const rules = `const valid = [
      body('username').trim().isLength({ min: 3, max: 20 }).withMessage('3 (three) to 20').matches(/^[a-zA-Z0-9_]+$/).withMessage('letters'),
      body("email", "that isn't (really) one").isEmail().normalizeEmail(),
      check('age').optional().isInt({ min: 18, max: 120 }),
      body('plan').isIn(['free', 'paid']),
      handle,
    ];`;
    expect(validatorSchema(rules)).toEqual({
      type: "object",
      properties: {
        username: { type: "string", minLength: 3, maxLength: 20, pattern: "^[a-zA-Z0-9_]+$" },
        email: { type: "string", format: "email" },
        age: { type: "integer", minimum: 18, maximum: 120 },
        plan: { type: "string", enum: ["free", "paid"] },
      },
      required: ["username", "email", "plan"],
    });
    const route = 'router.post("/signup", valid, auth.signup);';
    expect(followed(route, "routes/auth.js", files({ "routes/auth.js": `const { valid } = require("../rules");\n${route}`, "rules/index.js": rules }))[0]).toContain("body('plan')");
  });
});

describe("the values a field is compared with", () => {
  it("are listed once each", () => {
    expect(valuesInCode("role", 'if (role === "admin") a(); else if (role === "admin") b();', "")).toEqual(["admin"]);
    expect(valuesInCode("role", "", "")).toEqual([]);
  });
});
