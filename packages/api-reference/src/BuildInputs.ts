// Paths are relative to the repository root. Shared projections affect both
// producer fingerprints and the compiler's interpretation of those fingerprints.
const shared = [
  "packages/api-reference/src/BuildInputs.ts",
  "packages/api-reference/src/Fingerprint.ts",
  "packages/api-reference/src/SourceLocation.ts",
  "packages/api-reference/package.json",
  "packages/domain/src/ApiReference.ts",
  "packages/domain/src/ReleaseVersion.ts",
  "packages/domain/src/ApiReferenceSnapshot.ts",
  "pnpm-lock.yaml",
]

export const generator = [
  ...shared,
  "packages/api-reference/src/Generate.ts",
  "packages/api-reference/src/Snapshot.ts",
  "packages/api-reference/src/GitHub.ts",
  "packages/api-reference/src/Process.ts",
  "packages/api-reference/src/ReleaseTag.ts",
]

export const compiler = [
  ...shared,
  "packages/api-reference/src/Compiler.ts",
  "packages/api-reference/src/CompilationCache.ts",
  "packages/api-reference/src/Artifacts.ts",
  "packages/api-reference/src/Digest.ts",
  "packages/api-reference/src/ModuleDocument.ts",
  "packages/api-reference/src/Dataset.ts",
  "packages/api-reference/src/Release.ts",
  "packages/api-reference/src/ApiReference.ts",
  "packages/api-reference/src/CodeSnippet.ts",
  "packages/api-reference/src/Reflection.ts",
  "packages/api-reference/src/ReflectionSymbolResolver.ts",
  "packages/api-reference/src/ApiReferenceDataset.ts",
]
