// Prisma's custom outputs support TypeScript paths, but Node's default
// @prisma/client wrapper resolves .prisma/client relative to pnpm's virtual store.
// Both consumers use the same schema; make the actual runtime resolution match.
const { createRequire } = require("node:module");
const { cpSync, existsSync, mkdirSync, realpathSync } = require("node:fs");
const { resolve, dirname, join } = require("node:path");
const root = resolve(__dirname, "..");
for (const app of ["api", "worker"]) {
  const project = join(root, "apps", app);
  const requireFromApp = createRequire(join(project, "package.json"));
  const wrapper = realpathSync(requireFromApp.resolve("@prisma/client"));
  const generated = join(project, "node_modules", ".prisma", "client");
  const destination = resolve(dirname(wrapper), "../../.prisma/client");
  if (!existsSync(join(generated, "default.js")) || !existsSync(join(generated, "schema.prisma"))) {
    throw new Error("Missing generated Prisma client for " + app);
  }
  if (realpathSync(generated) !== (existsSync(destination) ? realpathSync(destination) : destination)) {
    mkdirSync(destination, { recursive: true });
    cpSync(generated, destination, { recursive: true, force: true });
  }
  const { PrismaClient } = requireFromApp("@prisma/client");
  const client = new PrismaClient();
  if (!client.payrollRun || !client.userProfile) throw new Error("Wrong runtime Prisma client for " + app);
  console.log("Canonical Prisma runtime client verified:", app);
}
