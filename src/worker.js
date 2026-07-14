/**
 * ============================================================================
 * FLU CLINIC 2 YOU (FC2Y) — REDEMPTION API WORKER
 * ----------------------------------------------------------------------------
 * BASELINE: a faithful, behaviour-identical mirror of the live `flu-clinic`
 * worker as deployed on 2026-06-03. No feature changes live in this file yet —
 * this is our known-good starting point for the sanitisation + reserve/release
 * sprint. Cloudflare's own version history remains the ultimate rollback point.
 *
 * Data flow:
 *   Edge Worker (auth + routing)  ->  per-voucher Durable Object `VoucherDO`
 *   (a single-threaded mutex turnstile)  ->  Glide
 *   (V1 SQL read to find the row + $rowID, then a cheap V2 PATCH to mutate).
 * ============================================================================
 */

// --- SECTION 0: EDGE INPUT SANITISATION ------------------------------------

/**
 * Voucher / redemption codes — trim + lowercase.
 *
 * Pharmacists type and paste these codes by hand, so stray whitespace and mixed
 * casing are routine (`  FC25-HASL-R4XO `, `fc25-hasl-r4xo`, ...). Glide's query
 * API can only do an exact match — its SQL subset allows no LOWER()/TRIM() in the
 * WHERE clause — so BOTH sides must be pre-normalised: codes are stored
 * lowercase+trimmed in Glide, and every code arriving here is normalised the same
 * way. That makes a lookup impossible to miss on casing or whitespace alone.
 */
function sanitize_voucher_code(raw_value) {
  return String(raw_value).trim().toLowerCase();
}

/**
 * Pharmacy / ODS codes — trim + uppercase.
 *
 * These are conventionally uppercase in the data already (TUL218, FWE23), so
 * normalising on the way in both matches how they are stored and keeps the
 * reservation ODS-lock comparison exact.
 */
function sanitize_pharmacy_code(raw_value) {
  return String(raw_value).trim().toUpperCase();
}

// --- SECTION 1: GLIDE API HELPERS ------------------------------------------

/**
 * Glide V1 read — queries the Big Table by human-readable columns using Glide's
 * SQL-subset endpoint. Paginates through results via the `next` continuation
 * token until `row_limit` rows have been collected.
 */
async function glide_v1_read(env, sql_query = "", params = [], row_limit = 1000) {
  try {
    let all_rows = [];
    let continuation_token = null;

    const app_id = env.GLIDE_APP_ID;
    const api_key = env.GLIDE_TEAM_KEY;
    let table_id = env.GLIDE_TABLE_ID;
    if (!table_id.startsWith("native-table-")) table_id = `native-table-${table_id}`;

    while (all_rows.length < row_limit) {
      const query_config = { tableName: table_id, utc: true };
      if (sql_query && sql_query.trim() !== "") {
        query_config.sql = sql_query;
        query_config.params = params;
      }
      if (continuation_token) query_config.startAt = continuation_token;

      const payload = { appID: app_id, queries: [query_config] };
      const response = await fetch("https://api.glideapp.io/api/function/queryTables", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${api_key}` },
        body: JSON.stringify(payload),
      });

      if (!response.ok) throw new Error(`glide_v1_read_failed_with_status: ${response.status}`);

      const data = await response.json();
      const query_result = data[0];

      if (query_result && query_result.rows) all_rows = all_rows.concat(query_result.rows);
      if (query_result && query_result.next) continuation_token = query_result.next;
      else break;
    }

    return all_rows.slice(0, row_limit);
  } catch (error) {
    console.error("error_in_glide_v1_read:", error.message);
    throw error;
  }
}

/**
 * Glide V2 update — the cheap mutation path. PATCHes a single row by its hidden
 * Row ID (0.001 updates vs the V1 read's 1 update per read).
 */
async function glide_v2_update(env, row_id, update_data) {
  const api_key = env.GLIDE_TEAM_KEY;
  let table_id = env.GLIDE_TABLE_ID;
  if (table_id.startsWith("native-table-")) table_id = table_id.replace("native-table-", "");

  try {
    if (!row_id) throw new Error("a_valid_row_id_must_be_provided_for_v2_mutations");

    const endpoint = `https://api.glideapps.com/tables/${table_id}/rows/${row_id}`;
    const response = await fetch(endpoint, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${api_key}`, "Content-Type": "application/json" },
      body: JSON.stringify(update_data),
    });

    if (!response.ok) throw new Error(`glide_v2_update_failed_with_status: ${response.status}`);
    return { success: true, status: response.status };
  } catch (error) {
    console.error("error_in_glide_v2_update:", error.message);
    throw error;
  }
}

// --- SECTION 2: BUSINESS LOGIC VALIDATORS ----------------------------------

/** Throws 404 if the voucher code is not present in Glide; else returns the row. */
async function voucher_exists(env, voucher_code) {
  let table_id = env.GLIDE_TABLE_ID;
  if (!table_id.startsWith("native-table-")) table_id = `native-table-${table_id}`;

  const sql_query = `SELECT * FROM "${table_id}" WHERE "ucdcA" = $1`;
  const fetched_rows = await glide_v1_read(env, sql_query, [voucher_code], 1);
  if (!fetched_rows || fetched_rows.length === 0) throw { status: 404, message: "voucher_not_found" };
  return fetched_rows[0];
}

/** Throws 400 if the voucher has not been activated (PRjtB falsy). */
function voucher_activated(row_data) {
  if (!row_data["PRjtB"]) throw { status: 400, message: "voucher_not_activated" };
  return true;
}

/** Throws 409 if the voucher has already been redeemed (YsmfI true). */
function is_redeemed(row_data) {
  const redemption_status = row_data["YsmfI"];
  if (redemption_status === true || redemption_status === "true") {
    throw { status: 409, message: "voucher_already_redeemed" };
  }
  return true;
}

/** Throws 403 (with the season window attached) if the current UTC time is out of season. */
function expiry_check(row_data) {
  const start_date = new Date(row_data["P5Ba6"]);
  const end_date = new Date(row_data["TACyQ"]);
  const current_time = new Date();

  if (current_time < start_date) {
    throw {
      status: 403,
      message: "voucher_not_yet_valid",
      active_from: row_data["P5Ba6"],
      expires_after: row_data["TACyQ"],
    };
  }
  if (current_time > end_date) {
    throw {
      status: 403,
      message: "voucher_expired",
      active_from: row_data["P5Ba6"],
      expires_after: row_data["TACyQ"],
    };
  }
  return true;
}

/** Mutates the row to Redeemed (YsmfI), stamps the pharmacy (Ng3Pu) and timestamp (rwt65). */
async function redeem(env, row_id, pharmacy_code) {
  if (!row_id) throw new Error("missing_internal_target_row_id");
  if (!pharmacy_code) throw new Error("missing_pharmacy_branch_identifier_code");

  const current_utc_time = new Date().toISOString();
  const update_payload = {
    YsmfI: true, // redeemed flag
    Ng3Pu: pharmacy_code, // pharmacy code from the API request
    rwt65: current_utc_time, // redemption timestamp (UTC ISO)
  };

  await glide_v2_update(env, row_id, update_payload);
  return {
    status: "success",
    code: 200,
    message: "voucher_successfully_redeemed",
    data: { redeemed_at: current_utc_time },
  };
}

// --- SECTION 3: THE DURABLE OBJECT (MUTEX TURNSTILE) -----------------------

export class VoucherDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.execution_queue = Promise.resolve(); // the mutex lock
  }

  // Enqueue every incoming request onto the single-file promise chain so that
  // concurrent hits on the same voucher code are processed strictly serially.
  async fetch(request) {
    return new Promise((resolve) => {
      this.execution_queue = this.execution_queue.then(async () => {
        try {
          const response = await this.process_transaction(request);
          resolve(response);
        } catch (error) {
          resolve(this.handle_error(error));
        }
      });
    });
  }

  async process_transaction(request) {
    const { voucher_code, pharmacy_code, requested_action } = await request.json();

    if (requested_action === "dev_wipe_memory") {
      await this.state.storage.deleteAll();
      return new Response(JSON.stringify({ status: "success", message: "DO_memory_wiped_to_zero_bytes" }), { status: 200 });
    }

    // Local SSD fast-path: a redeemed voucher leaves an is_spent note here for
    // ~5 minutes so a rapid second scan is rejected without waiting on Glide.
    const locally_spent = await this.state.storage.get("is_spent");
    const row_data = await voucher_exists(this.env, voucher_code);

    if (requested_action === "check_existence_only") {
      return new Response(JSON.stringify({ status: "success", message: "voucher_exists", data: row_data }), { status: 200 });
    }

    if (requested_action === "check_activation_only") {
      voucher_activated(row_data);
      return new Response(JSON.stringify({ status: "success", message: "voucher_is_activated" }), { status: 200 });
    }

    if (requested_action === "check_redemption_only") {
      if (locally_spent) throw { status: 409, message: "voucher_already_redeemed" };
      is_redeemed(row_data);
      return new Response(JSON.stringify({ status: "success", message: "voucher_is_available_for_use" }), { status: 200 });
    }

    if (requested_action === "check_expiry_only") {
      expiry_check(row_data);
      return new Response(JSON.stringify({
        status: "success",
        message: "voucher_is_within_valid_season_dates",
        data: { active_from: row_data["P5Ba6"], expires_after: row_data["TACyQ"] },
      }), { status: 200 });
    }

    if (requested_action === "execute_master_redemption") {
      if (locally_spent) throw { status: 409, message: "voucher_already_redeemed" };
      voucher_activated(row_data);
      is_redeemed(row_data);
      expiry_check(row_data);

      const database_row_id = row_data["$rowID"];
      const final_result = await redeem(this.env, database_row_id, pharmacy_code);

      await this.state.storage.put("is_spent", true);
      await this.state.storage.setAlarm(Date.now() + 5 * 60 * 1000); // 5-minute auto-destruct

      return new Response(JSON.stringify(final_result), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    return new Response(JSON.stringify({ error: "unrecognized_internal_durable_action" }), { status: 400 });
  }

  // Fires 5 minutes after a redemption; wipes the DO's local storage back to 0 bytes.
  async alarm() {
    try {
      await this.state.storage.deleteAll();
    } catch (error) {
      console.error("critical_exception_during_durable_storage_auto_destruct_alarm:", error.message);
    }
  }

  // Translates thrown business-logic objects into standard JSON error responses.
  handle_error(error) {
    const operational_status = error.status || 500;
    const operational_message = error.message || "internal_durable_object_server_crash";
    const error_response = { error: "business_logic_violation", details: operational_message };

    if (operational_status === 403 && error.active_from) {
      error_response.active_from = error.active_from;
      error_response.expires_after = error.expires_after;
    }

    return new Response(JSON.stringify(error_response), {
      status: operational_status,
      headers: { "Content-Type": "application/json" },
    });
  }
}

// --- SECTION 4: EDGE ROUTER (THE BOUNCER) ----------------------------------

/**
 * Route table — maps each public path to its internal Durable Object action and
 * the parameters that must be present on the request.
 *
 * Declaring the contract per-route (rather than one global check) means the
 * existing pharmacy endpoints keep requiring voucher_code + pharmacy_code and
 * keep their exact 422 error code, while new endpoints can require what they
 * actually need. Adding an endpoint is a one-line change.
 */
const ROUTE_TABLE = {
  "/voucher_exists": {
    action: "check_existence_only",
    requires: ["voucher_code", "pharmacy_code"],
    missing_error: "missing_required_voucher_code_or_pharmacy_code_parameters",
  },
  "/voucher_activated": {
    action: "check_activation_only",
    requires: ["voucher_code", "pharmacy_code"],
    missing_error: "missing_required_voucher_code_or_pharmacy_code_parameters",
  },
  "/expiry_check": {
    action: "check_expiry_only",
    requires: ["voucher_code", "pharmacy_code"],
    missing_error: "missing_required_voucher_code_or_pharmacy_code_parameters",
  },
  "/is_redeemed": {
    action: "check_redemption_only",
    requires: ["voucher_code", "pharmacy_code"],
    missing_error: "missing_required_voucher_code_or_pharmacy_code_parameters",
  },
  "/redeem": {
    action: "execute_master_redemption",
    requires: ["voucher_code", "pharmacy_code"],
    missing_error: "missing_required_voucher_code_or_pharmacy_code_parameters",
  },
  "/dev_wipe": {
    action: "dev_wipe_memory",
    requires: ["voucher_code", "pharmacy_code"],
    missing_error: "missing_required_voucher_code_or_pharmacy_code_parameters",
  },
};

/**
 * Normalises the request body's parameter names.
 *
 * BeWell's booking portal speaks `redemption_code` / `odsCode`, while the existing
 * pharmacy integrations speak `voucher_code` / `pharmacy_code`. Both vocabularies
 * are accepted so neither side has to change, and everything downstream of here
 * sees one consistent shape.
 */
function read_request_params(client_payload) {
  return {
    voucher_code:
      client_payload.voucher_code ?? client_payload.redemption_code ?? client_payload.code ?? null,
    pharmacy_code:
      client_payload.pharmacy_code ?? client_payload.odsCode ?? client_payload.ods_code ?? null,
    reservation_id:
      client_payload.reservationId ?? client_payload.reservation_id ?? null,
    service: client_payload.service ?? null,
    appointment_date:
      client_payload.appointmentDate ?? client_payload.appointment_date ?? null,
    appointment_uuid:
      client_payload.appointmentUuid ?? client_payload.appointment_uuid ?? null,
  };
}

export default {
  async fetch(request, env) {
    try {
      if (request.method !== "POST") {
        return new Response(JSON.stringify({ error: "method_not_allowed" }), { status: 405 });
      }

      const authentication_header = request.headers.get("Authorization");
      if (!authentication_header || !authentication_header.startsWith("Bearer ")) {
        return new Response(JSON.stringify({ error: "missing_or_malformed_bearer_auth_header" }), { status: 401 });
      }

      const safe_api_token = authentication_header.split(" ")[1];
      const client_identity_profile = await env.AUTH_KEYS.get(safe_api_token);
      if (!client_identity_profile) {
        return new Response(JSON.stringify({ error: "unauthorized_api_access_credential_token" }), { status: 401 });
      }

      const url_endpoint_path = new URL(request.url).pathname;
      const matched_route = ROUTE_TABLE[url_endpoint_path];
      if (!matched_route) {
        return new Response(JSON.stringify({ error: "requested_api_endpoint_resource_not_found" }), { status: 404 });
      }

      const client_payload = await request.json().catch(() => ({}));
      const request_params = read_request_params(client_payload);

      const missing_parameters = matched_route.requires.filter((name) => !request_params[name]);
      if (missing_parameters.length > 0) {
        return new Response(JSON.stringify({ error: matched_route.missing_error }), { status: 422 });
      }

      // Normalise both identifiers at the edge (see SECTION 0). The voucher code
      // also becomes the Durable Object shard key below, so it must be stable.
      const sanitized_voucher_code = sanitize_voucher_code(request_params.voucher_code);
      const sanitized_pharmacy_code = request_params.pharmacy_code
        ? sanitize_pharmacy_code(request_params.pharmacy_code)
        : null;

      // Derive the globally-unique shard for this voucher code and hand off.
      const sharded_durable_id = env.VOUCHER_DO.idFromName(sanitized_voucher_code);
      const target_durable_instance_stub = env.VOUCHER_DO.get(sharded_durable_id);

      const forward_durable_payload = {
        voucher_code: sanitized_voucher_code,
        pharmacy_code: sanitized_pharmacy_code,
        requested_action: matched_route.action,
        reservation_id: request_params.reservation_id,
        service: request_params.service,
        appointment_date: request_params.appointment_date,
        appointment_uuid: request_params.appointment_uuid,
      };

      return await target_durable_instance_stub.fetch(new Request(request.url, {
        method: "POST",
        body: JSON.stringify(forward_durable_payload),
      }));
    } catch (error) {
      console.error("critical_edge_worker_router_crash_intercepted:", error.message);
      return new Response(JSON.stringify({ error: "global_edge_network_router_timeout", details: error.message }), { status: 500 });
    }
  },
};
