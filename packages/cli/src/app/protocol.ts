/** Local browser protocol. Only the app bearer belongs in sessionStorage. */
import type { SourceGrantPolicy, Grant, AgentEnrollmentResult, SubjectLabel, WorldReadResult } from '@kizuki/core';
import type { ServeIntent, SupervisorKind, SupervisorState } from '@kizuki/core';
import type { inspectOwnerPageCorrectionTargets } from '@kizuki/core';
export type AppWorldCorrectionTarget = { readonly world_claim: { readonly kind: 'claim'; readonly token: string } };
export type AppCorrectionRequest = { statement: string; object?: string } & (
    { claim_id: string; target?: never } | { target: AppWorldCorrectionTarget; claim_id?: never }
);
export interface AppLocalCapabilities {
    retrieval: 'fts5' | 'embedded_pg' | 'external_pg' | 'custom' | 'unavailable';
    embedding: 'none' | 'gguf' | 'local_http' | 'unavailable';
    memt: 'off' | 'local_hybrid' | 'gpu_configured' | 'unavailable';
    memt_model?: string | null;
}
export type AppMemtSensitivity = 'public' | 'work' | 'personal' | 'private';
export type AppMemtOutcome = 'verified' | 'observed' | 'failed' | 'superseded';
export interface AppMemtSnapshotSummary {
    partition_key: string;
    sensitivity_ceiling: AppMemtSensitivity;
    snapshot_name: string;
    event_watermark: string;
    taint_state: 'clean' | 'stale' | 'purged_invalidated';
    source_count: number;
    updated_at: string;
}
export interface AppMemtStatus {
    mode: 'off' | 'local_hybrid' | 'gpu_configured' | 'unavailable';
    enabled: boolean;
    gpu_configured: boolean;
    api_key_configured: boolean;
    registry_present: boolean;
    model: string | null;
    default_partition: string;
    checked_at: string;
    experiences: {
        total: number;
        verified: number;
        observed: number;
        failed: number;
        uninternalized: number;
    };
    snapshots: {
        total: number;
        clean: number;
        stale: number;
        purged_invalidated: number;
        partitions: AppMemtSnapshotSummary[];
    };
}
export interface AppMemtExperienceItem {
    id: string;
    domain: string;
    scope_key: string;
    sensitivity: AppMemtSensitivity;
    condition: string;
    recommendation: string;
    verification: string;
    outcome: AppMemtOutcome;
    confidence: number;
    use_count: number;
    citations: string[];
    internalized_in_snapshot: string | null;
    has_embedding: boolean;
    updated_at: string;
    score?: number;
    trace?: AppMemtEngramTrace;
}
/** An engram's derived trace, projected read-only to the time of the request. */
export interface AppMemtEngramTrace {
    state: 'active' | 'fading' | 'dormant';
    strength: number;
    stability: number;
    accessibility: number;
    use_count: number;
    last_used_at: string | null;
    standing: boolean;
    is_lesson: boolean;
    link_count: number;
}
export interface AppMemtExperiencesResponse {
    experiences: AppMemtExperienceItem[];
    domains: string[];
    truncated: boolean;
    mode: 'list' | 'search';
}
export interface AppServiceStatus {
    intent: ServeIntent | 'unknown';
    kind: SupervisorKind;
    state: SupervisorState;
    detail: string;
    checked_at: string;
    /** True when the native service belongs to another workspace with the same identity, so enabling here would be refused. */
    other_workspace?: true;
    /** Read-only local search, embedding, and MemT configuration summary (zero network probes, no secrets or paths). */
    local_capabilities?: AppLocalCapabilities;
}
export const APP_API_PREFIX = '/app/v1/';
export interface AppError {
    code: string;
    retryable: boolean;
}
export type AppResponse<T> = {
    ok: true;
    data: T;
} | {
    ok: false;
    error: AppError;
};
export interface AppSource {
    source_key: string;
    connector_id: string;
    display_name: string;
    state: string;
    consent: string;
    revision: number;
    required_fields: string[];
    last_run: string | null;
    backfill_complete: boolean | null;
    stored: number;
    errors: number;
    revoke_operation: string | null;
    purge_blockers: string[];
    model_consent: 'local_only' | 'current' | 'different_model' | 'unavailable';
}
export type AppModelSelection =
    | { kind: 'none' }
    | { kind: 'openai_compatible'; base_url: string; model: string }
    | { kind: 'chatgpt_subscription'; model?: string; base_url?: string };
export interface AppChatGptSubscriptionStatus {
    signed_in: boolean;
    has_refresh_token: boolean;
    expires_at: string | null;
    expired: boolean;
    account_email: string | null;
    plan_type: string | null;
    rate_limited: boolean;
    rate_limited_until: string | null;
    usage_cap_reached: boolean;
    last_error_code: string | null;
    last_ok_at: string | null;
    retention_class: 'logged_and_trained';
    terms_disclosure: string;
}
export interface AppModelTest {
    revision: string;
    at: string;
    outcome: 'succeeded' | 'failed';
    latency_ms: number;
    error_code: string | null;
}
export interface AppModelStatus {
    revision: string;
    selection:
        | { kind: 'none' }
        | { kind: 'openai_compatible'; base_url: string; model: string; model_endpoint: string }
        | { kind: 'chatgpt_subscription'; base_url: string; model: string; model_endpoint: string; retention: 'logged_and_trained' };
    credential: 'none' | 'configured' | 'unavailable';
    last_test: AppModelTest | null;
    subscription?: AppChatGptSubscriptionStatus;
}
export type AppModelCredential = { action: 'keep' | 'clear' } | { action: 'replace'; value: string };
export interface AppCatalogEntry {
    id: 'markdown' | 'gmail' | 'google-calendar';
    title: string;
    available: boolean;
    detail: string;
    fields: string[];
    required_fields: string[];
}
export interface AppOperationAuth {
    provider: string;
    flow: 'pkce_loopback' | 'device_code';
    destination: string;
    requested_access: string;
    auth_url: string;
    browser_opened: boolean;
    user_code: string | null;
    ssh_port_forward: string | null;
    auth_notices: string[];
    cancellation: string;
}
export interface AppOperation {
    id: string;
    kind: string;
    state: 'running' | 'succeeded' | 'failed' | 'unknown';
    stage: string;
    counts: {
        stored: number;
        duplicates: number;
        errors: number;
        suppressed?: number;
    } | null;
    auth?: AppOperationAuth | null;
    result: {
        message: string;
        source_key?: string;
        receipt_id?: string;
        rewritten_pages?: number;
        recovery_pending?: { receipt_id: string; phase: 'write' | 'projection' }[];
        agent?: { receipt: AgentEnrollmentResult; mcp: { command: string; args: string[] } | null };
        run?: {
            run_id: string;
            status: string;
            canon_writes: number;
            claims_extracted: number;
            model_calls: number;
            model_configured: boolean;
        };
        chatgpt_subscription?: {
            signed_in: boolean;
            model?: string;
            retention_class: 'logged_and_trained';
            terms_disclosure: string;
        };
    } | null;
    error: AppError | null;
}
export interface AppHit {
    id: string;
    scope: 'canon' | 'ledger';
    title: string;
    text: string;
    citations: string[];
    sensitivity: string;
    taint?: 'clean' | 'quoted';
    subject_labels?: SubjectLabel[];
}
export interface AppReceipt {
    id: string;
    at: string;
    action: string;
    page: string;
    reverted: boolean;
}
export interface AppProtocol {
    attention_disposition: { request: { cue: string; action: "dismiss" | "snooze"; until?: string }; response: import("@kizuki/core/world").AttentionCandidate };
    world_view: { request: Record<string, unknown>; response: WorldReadResult };
    status: {
        request: {};
        response: {
            vault: {
                ready: boolean;
                name: string;
            };
            setup_no_service: boolean;
            setup_supervisor: 'systemd' | 'launchd' | 'none';
            setup_location: string;
            visibility_epoch: string;
            operations: AppOperation[];
        };
    };
    catalog: {
        request: {};
        response: {
            sources: AppCatalogEntry[];
        };
    };
    initialize: {
        request: {
            path?: string;
            no_service?: boolean;
        };
        response: {
            operation_id: string;
        };
    };
    service_status: { request: {}; response: AppServiceStatus };
    install_service: { request: {}; response: { operation_id: string } };
    memt_status: { request: {}; response: AppMemtStatus };
    memt_experiences: {
        request: {
            query?: string;
            domain?: string;
            outcome?: 'all' | AppMemtOutcome;
            ceiling?: AppMemtSensitivity;
            limit?: number;
        };
        response: AppMemtExperiencesResponse;
    };
    model_status: { request: {}; response: AppModelStatus };
    model_save: {
        request: { expected_revision: string; selection: AppModelSelection; credential: AppModelCredential };
        response: AppModelStatus;
    };
    model_test: { request: { expected_revision: string }; response: { operation_id: string } };
    model_chatgpt_login: { request: { model?: string; no_browser?: boolean; device_code?: boolean }; response: { operation_id: string } };
    model_chatgpt_logout: { request: {}; response: { operation_id: string } };
    source_model_consent: {
        request: { source_key: string; expected_revision: number; expected_model_revision: string; operation_id: string; allow: boolean };
        response: { source_key: string; revision: number; status: string };
    };
    run_pass: { request: {}; response: { operation_id: string } };
    agents: { request: {}; response: { agents: { agent_id: string; name: string; grant: Grant; revoked_at: string | null }[] } };
    agent_enroll: { request: { name: string; grant: Grant; operation_id: string }; response: { operation_id: string } };
    agent_revoke: { request: { name: string }; response: { operation_id: string } };
    correction_targets: { request: { page_id: string }; response: ReturnType<typeof inspectOwnerPageCorrectionTargets> };
    correction_preview: { request: AppCorrectionRequest; response: { answer: string; affected_pages: number | null } };
    correct: { request: AppCorrectionRequest; response: { operation_id: string } };
    sources: {
        request: {};
        response: {
            sources: AppSource[];
        };
    };
    enroll: {
        request: {
            provider: 'markdown' | 'gmail' | 'google-calendar';
            path?: string;
            fields?: string[];
            calendar_id?: string;
            source_key?: string;
            new_source?: boolean;
        };
        response: {
            operation_id: string;
        };
    };
    consent: {
        request: {
            source_key: string;
            expected_revision: number;
            operation_id: string;
            policy: SourceGrantPolicy;
        };
        response: {
            source_key: string;
            revision: number;
            status: string;
        };
    };
    revoke: {
        request: {
            source_key: string;
            expected_revision: number;
            operation_id: string;
        };
        response: {
            operation_id: string;
        };
    };
    resume_revocation: {
        request: {
            source_key: string;
            operation_id: string;
        };
        response: {
            operation_id: string;
        };
    };
    capture: {
        request: {
            source_key: string;
            mode: 'backfill' | 'sync';
        };
        response: {
            operation_id: string;
        };
    };
    query: {
        request: {
            text: string;
            limit?: number;
        };
        response: {
            hits: AppHit[];
            withheld: number;
            degraded: string[];
        };
    };
    activity: {
        request: {
            limit?: number;
        };
        response: {
            receipts: AppReceipt[];
        };
    };
    undo: {
        request: {
            receipt_id: string;
            cascade?: boolean;
        };
        response: {
            operation_id: string;
        };
    };
    operation: {
        request: {
            id: string;
        };
        response: AppOperation;
    };
}
export type AppRoute = keyof AppProtocol;
