import { NextResponse } from "next/server";
import { getAppBaseUrl } from "@/lib/auth";
import {
  VAULT_API_ENDPOINTS,
  getGroupedVaultRoutes,
} from "@/lib/api-registry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET() {
  const baseUrl = getAppBaseUrl();
  const routes = getGroupedVaultRoutes();

  return NextResponse.json(
    {
      ok: true,
      service: "SSE Vault",
      version: "3.0.0",
      baseUrl,
      totalRoutes: routes.length,
      totalEndpoints: VAULT_API_ENDPOINTS.length,
      endpoints: VAULT_API_ENDPOINTS,
      routes,
    },
    { status: 200, headers: CORS_HEADERS }
  );
}
