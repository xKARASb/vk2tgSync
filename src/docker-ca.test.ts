import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readRepo(name: string): string {
  return readFileSync(path.join(root, name), "utf8");
}

describe("Russian Trusted CA", () => {
  it("points the runtime image at the committed bundle and keeps TLS verification on", () => {
    const dockerfile = readRepo("Dockerfile");
    const stages = dockerfile.split(/^FROM /m).slice(1);
    const runtime = stages.at(-1) ?? "";

    expect(runtime.startsWith("node:22-bookworm-slim")).toBe(true);
    expect(dockerfile).toContain("NODE_EXTRA_CA_CERTS");
    expect(dockerfile).not.toContain("NODE_TLS_REJECT_UNAUTHORIZED");
    expect(runtime).toContain("COPY certs/russian_trusted_ca.pem /app/certs/russian_trusted_ca.pem");
    expect(runtime).toContain("NODE_EXTRA_CA_CERTS=/app/certs/russian_trusted_ca.pem");

    const pem = readRepo("certs/russian_trusted_ca.pem");
    expect(pem.match(/-----BEGIN CERTIFICATE-----/g)).toHaveLength(2);

    const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
    expect(blocks).toHaveLength(2);
    const rootCert = new X509Certificate(blocks[0] ?? "");
    const subCert = new X509Certificate(blocks[1] ?? "");
    expect(rootCert.ca).toBe(true);
    expect(rootCert.subject).toContain("CN=Russian Trusted Root CA");
    expect(rootCert.issuer).toBe(rootCert.subject);
    expect(subCert.ca).toBe(true);
    expect(subCert.subject).toContain("CN=Russian Trusted Sub CA");
    expect(subCert.issuer).toBe(rootCert.subject);
    expect(subCert.verify(rootCert.publicKey)).toBe(true);
  });
});
