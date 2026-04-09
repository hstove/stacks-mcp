export interface ApiSpec {
  name: string;
  specUrl: string;
  baseUrl: string;
}

export const API_SPECS: ApiSpec[] = [
  {
    name: "stacks-core",
    specUrl:
      "https://raw.githubusercontent.com/stacks-network/stacks-core/master/docs/rpc/openapi.yaml",
    baseUrl: "https://api.mainnet.hiro.so",
  },
  {
    name: "stacks-blockchain-api",
    specUrl:
      "https://raw.githubusercontent.com/hirosystems/stacks-blockchain-api/master/openapi.yaml",
    baseUrl: "https://api.mainnet.hiro.so",
  },
  {
    name: "slotwatch",
    specUrl: "https://api.slotwatch.dev/openapi.json",
    baseUrl: "https://api.slotwatch.dev",
  },
];

export async function fetchSpec(url: string): Promise<Record<string, unknown>> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch spec from ${url}: ${res.status}`);
  const text = await res.text();

  if (url.endsWith(".yaml") || url.endsWith(".yml")) {
    // YAML specs need to be parsed — use a simple approach
    // The openApiMcpServer resolves $refs internally
    const { parse } = await import("yaml");
    return parse(text) as Record<string, unknown>;
  }

  return JSON.parse(text) as Record<string, unknown>;
}
