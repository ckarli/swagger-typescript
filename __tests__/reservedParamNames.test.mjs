import { promises as fs } from "fs";
import path from "path";
import ts from "typescript";
import { cleanOutputDir, generator } from "./main/utils.mjs";

const dir = "./__tests__/outputs/reservedParamNames";

const keyParam = {
  name: "key",
  in: "path",
  required: true,
  schema: { type: "string" },
};

const swaggerJson = {
  openapi: "3.0.0",
  info: { title: "Test API", version: "1.0.0" },
  paths: {
    "/layouts/{key}/": {
      get: {
        operationId: "layouts_retrieve",
        parameters: [keyParam],
        responses: { 200: { description: "OK" } },
      },
      put: {
        operationId: "layouts_update",
        parameters: [keyParam],
        requestBody: {
          content: {
            "application/json": { schema: { type: "object" } },
          },
        },
        responses: { 200: { description: "OK" } },
      },
    },
  },
};

// Duplicate identifier / cannot redeclare block-scoped variable
const REDECLARE_CODES = [2300, 2451];

describe("path params named like template locals", () => {
  afterAll(async () => {
    await cleanOutputDir(dir);
  });


  test("a {key} path param does not redeclare hook locals", async () => {
    const { "hooks.ts": hooks, "services.ts": services } = await generator(
      { url: `${dir}/swagger.json`, dir, reactHooks: true, createSuspenseHooks: true },
      swaggerJson,
    );

    // Mutation variables keep the `key` property; only the binding is renamed
    expect(hooks).toContain("const { key: key_, requestBody, configOverride } = _o");
    // The URL template still gets the `key` placeholder
    expect(services).toContain("{ key: key_ }");

    // Generated files carry @ts-nocheck, which hides redeclarations from tsc;
    // strip it so the check sees what a bundler parser sees.
    const checkDir = path.join(dir, "check");
    await fs.mkdir(checkDir, { recursive: true });
    const files = { "hooks.ts": hooks, "services.ts": services };
    for (const [name, code] of Object.entries(files)) {
      await fs.writeFile(
        path.join(checkDir, name),
        code.replace("//@ts-nocheck", ""),
      );
    }
    const program = ts.createProgram(
      Object.keys(files).map((name) => path.join(checkDir, name)),
      { noEmit: true, strict: true, skipLibCheck: true },
    );
    const redeclared = ts
      .getPreEmitDiagnostics(program)
      .filter((d) => REDECLARE_CODES.includes(d.code))
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    expect(redeclared).toEqual([]);
  });
});
