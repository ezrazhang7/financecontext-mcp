export type FinanceContextConfig = {
  allowedHosts?: string[];
  authorizationServerIssuer: string;
  expectedAudience?: string;
  host: string;
  jwksUrl: string;
  port: number;
  publicBaseUrl: string;
  supabaseKey: string;
  supabaseUrl: string;
};

function readRequired(name: string): string {
  const value = process.env[name]?.trim();

  if (!value) {
    throw new Error(`Missing required environment variable ${name}.`);
  }

  return value;
}

function readOptional(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

export function loadConfig(): FinanceContextConfig {
  const supabaseUrl = readRequired("SUPABASE_URL").replace(/\/+$/, "");
  const supabaseKey =
    readOptional("SUPABASE_ANON_KEY") ??
    readOptional("SUPABASE_PUBLISHABLE_KEY");

  if (!supabaseKey) {
    throw new Error(
      "Missing SUPABASE_ANON_KEY or SUPABASE_PUBLISHABLE_KEY for FinanceContext MCP.",
    );
  }

  const host = readOptional("MCP_HOST") ?? "127.0.0.1";
  const port = Number.parseInt(readOptional("MCP_PORT") ?? "3333", 10);
  const publicBaseUrl =
    readOptional("MCP_PUBLIC_BASE_URL") ?? `http://${host}:${port}`;
  const authorizationServerIssuer =
    readOptional("SUPABASE_ISSUER") ?? `${supabaseUrl}/auth/v1`;

  return {
    allowedHosts: readOptional("MCP_ALLOWED_HOSTS")
      ?.split(",")
      .map((value) => value.trim())
      .filter(Boolean),
    authorizationServerIssuer,
    expectedAudience: readOptional("SUPABASE_EXPECTED_AUDIENCE"),
    host,
    jwksUrl:
      readOptional("SUPABASE_JWKS_URL") ??
      `${authorizationServerIssuer}/.well-known/jwks.json`,
    port,
    publicBaseUrl: publicBaseUrl.replace(/\/+$/, ""),
    supabaseKey,
    supabaseUrl,
  };
}
