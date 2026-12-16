import {
  NativeGatewayCoreClient,
  NativeGatewayCoreIdentityError,
  NativeGatewayCoreRejectedError,
  NativeGatewayCoreUnavailableError,
  type TriggerRequest,
  type TriggerResponse,
} from '@botmux-ai/native-gateway-sdk';

export interface DingtalkCore {
  trigger(request: TriggerRequest): Promise<TriggerResponse>;
  result(sessionId: string, triggerId: string): Promise<TriggerResponse>;
  interrupt(sessionId: string, triggerId: string): Promise<void>;
}

/** Existing gateway-facing refusal; the SDK remains an internal implementation detail. */
export class DingtalkCoreRejectedError extends Error {
  constructor(readonly status: number) { super('dingtalk_core_request_rejected'); }
}

export interface DingtalkHttpCoreOptions {
  url: string;
  /** Retained for source compatibility; authenticated boot state is owned by the SDK client. */
  bootId?: string;
  credential: string;
  signal?: AbortSignal;
  expectedPid: number;
  expectedBotId: string;
}

/**
 * Thin DingTalk adapter over the authenticated SDK client. The same instance
 * must be proved before business calls; no fallback credential, URL or replay.
 */
export class DingtalkHttpCore implements DingtalkCore {
  readonly #client: NativeGatewayCoreClient;
  readonly #allowReproof: boolean;

  constructor(options: DingtalkHttpCoreOptions | { client: NativeGatewayCoreClient }) {
    // The object form is used by proveDingtalkCore after a successful proof.
    // Raw construction remains fail-closed with zero requests before proof.
    this.#allowReproof = 'client' in options;
    this.#client = 'client' in options ? options.client : new NativeGatewayCoreClient({
      url: options.url,
      credential: options.credential,
      expectedPid: options.expectedPid,
      expectedBotId: options.expectedBotId,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  async #call<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) {
      if (error instanceof NativeGatewayCoreRejectedError) {
        if (error.status === 409) {
          // A wrong/changed boot invalidates the SDK socket. Prove the exact
          // dedicated PID/bot again so the bridge's subsequent result lookup
          // can distinguish cancellation from a replacement. Never replay the
          // rejected trigger/interrupt business operation here.
          try { await this.#client.prove(); }
          catch { throw new Error('dingtalk_core_unavailable'); }
        }
        throw new DingtalkCoreRejectedError(error.status);
      }
      if (error instanceof NativeGatewayCoreIdentityError) {
        if (this.#allowReproof && error.code === 'native_gateway_core_proof_required') {
          // Both SDK sources of this code precede the business body write:
          // missing boot/socket, or expected-socket mismatch before req.end().
          // Re-prove only; never invoke the operation again in this call. The
          // bridge's next ordinary tick performs the first actual send.
          try { await this.#client.prove(); }
          catch { /* preserve the original retryable/unconfirmed outcome */ }
        }
        throw new Error('dingtalk_core_unavailable');
      }
      if (error instanceof NativeGatewayCoreUnavailableError) {
        throw new Error('dingtalk_core_unavailable');
      }
      throw error;
    }
  }

  trigger(request: TriggerRequest): Promise<TriggerResponse> {
    return this.#call(() => this.#client.trigger(request));
  }

  result(sessionId: string, triggerId: string): Promise<TriggerResponse> {
    return this.#call(() => this.#client.result(sessionId, triggerId));
  }

  async interrupt(sessionId: string, triggerId: string): Promise<void> {
    await this.#call(() => this.#client.interrupt(sessionId, triggerId));
  }
}
