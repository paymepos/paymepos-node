/**
 * Two routes the SDK needs that are in no published spec yet, declared in the shape
 * `openapi-typescript` emits. Drop this file once they appear in `spec/`.
 */

export interface TestSandbox {
  client: { uuid: string };
  stores: { pos: { uuid: string }; ecom: { uuid: string } };
  terminal: { uuid: string; terminalId: string };
  apiKeys: { ecom: string; pos: string };
  claim: { url: string; expiresAt: string };
}

export interface IntegrationStatus {
  recipes: Array<{ slug: string; done: boolean; [field: string]: unknown }>;
}

/** Body of `POST /authentication/v1/auth/testSandboxes`. The idempotency key goes in the header. */
export interface TestSandboxRequest {
  appDescription: string;
  company?: string;
  source?: string;
}

/** Only the parts `openapi-fetch` reads: the method, its header, body and success answer. */
export interface ExtraPaths {
  '/authentication/v1/auth/testSandboxes': {
    /** Creates a test client with test keys, without an account. Needs no key. */
    post: {
      parameters: { header: { 'Idempotency-Key': string } };
      requestBody: { content: { 'application/json': TestSandboxRequest } };
      responses: { 201: { content: { 'application/json': { data: TestSandbox } } } };
    };
  };
  '/developers/v1/client/integrationStatus': {
    /** Progress per guide. Test platform only. */
    get: { responses: { 200: { content: { 'application/json': { data: IntegrationStatus } } } } };
  };
}
