/**
 * ============================================================================
 * FLU CLINIC 2 YOU (FC2Y) — REDEMPTION API WORKER
 * ----------------------------------------------------------------------------
 * Data flow:
 *   Edge Worker (auth + routing)  ->  per-voucher Durable Object `VoucherDO`
 *   (a single-threaded mutex turnstile)  ->  Glide
 *   (V1 SQL read to find the row + $rowID, then a cheap V2 PATCH to mutate).
 *
 * Voucher lifecycle:
 *   Available -> Activated -> [Reserved] -> Redeemed
 *
 * `Reserved` is an OPTIONAL lock used by third-party booking portals (BeWell).
 * A voucher NEVER has to be reserved in order to be redeemed — walk-in
 * redemption is completely unchanged. Reserving only adds one extra rule: while
 * a voucher is held, it can be redeemed by the reserving pharmacy and no other.
 * ----------------------------------------------------------------------------
 * ENDPOINT MAP  (all POST, Bearer auth; full spec in docs/api-reference.md)
 *
 *   /redeem            spend it. gates in order: exists(404) -> spent-cache(409)
 *                      -> activated(400) -> not-redeemed(409) -> in-season(403)
 *                      -> reservation/ODS lock(403, LAST) -> redeem
 *   /validate          read-only eligibility + reservation state (never mutates)
 *   /reserve           Activated -> Reserved. same reservationId reschedules
 *   /release           Reserved -> Activated (cancel / no-show)
 *   /voucher_exists     ) the original read-only helpers —
 *   /voucher_activated  ) each runs a single check and is
 *   /is_redeemed        ) unchanged by the reserve/release work
 *   /expiry_check       )
 *   /dev_wipe          internal: wipe a voucher's Durable Object memory (tests)
 *
 * Codes are trimmed+lowercased; ODS codes trimmed+uppercased. Field aliases:
 * voucher_code|redemption_code|code ; pharmacy_code|odsCode. See ROUTE_TABLE.
 * ============================================================================
 */

// --- SECTION 0: CONFIG, GLIDE COLUMN MAP & EDGE SANITISATION ---------------

/**
 * Every Glide column this worker touches, in one place. Glide column IDs are
 * opaque 5-character strings, so naming them here keeps the business logic
 * readable and makes a schema change a one-line edit.
 */
const COLS = {
  // Identity
  voucher_code: "ucdcA",

  // Activation
  activated: "PRjtB",

  // Redemption
  redeemed: "YsmfI",
  redeemed_at: "rwt65",
  redeemed_by_pharmacy: "Ng3Pu",

  // Season window
  season_active_from: "P5Ba6",
  season_expires_after: "TACyQ",

  // Reserve & release (BeWell booking portal)
  reserved: "EbhPG",
  reservation_id: "8ewhF",
  reservation_ods_code: "N0NHK",
  reservation_expires_at: "3Ut4G",
  reservation_service: "s08CS",
  reservation_appointment_at: "m7dYW",
  reservation_appointment_id: "gwS5p",
};

/** How long after the appointment we keep holding the lock before auto-releasing. */
const DEFAULT_AUTO_RELEASE_BUFFER_MINUTES = 120;

/** How long a Durable Object keeps its local notes before evaporating to 0 bytes. */
const DO_CLEANUP_DELAY_MS = 5 * 60 * 1000;

/** Resolves the auto-release buffer from config, falling back to the default. */
function auto_release_buffer_ms(env) {
  const configured = parseInt(env.AUTO_RELEASE_BUFFER_MINUTES, 10);
  const minutes =
    Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_AUTO_RELEASE_BUFFER_MINUTES;
  return minutes * 60 * 1000;
}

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

/**
 * Glide mutation via the function endpoint (`set-columns-in-row`).
 *
 * We use the cheap V2 PATCH for everything that SETS a value. But V2 silently
 * ignores empty strings and nulls, so it physically cannot CLEAR a cell — a
 * release sent through it would flip the Reserved flag and strand the reservation
 * id, ODS, deadline and appointment on the row forever. This endpoint — the one
 * Glide's own client uses — does honour "" as "empty this cell".
 *
 * It is the pricier of the two APIs, so it is reserved strictly for clearing,
 * which only happens on a release or an auto-release.
 */
async function glide_v1_mutate(env, row_id, column_values) {
  const app_id = env.GLIDE_APP_ID;
  const api_key = env.GLIDE_TEAM_KEY;
  let table_id = env.GLIDE_TABLE_ID;
  if (!table_id.startsWith("native-table-")) table_id = `native-table-${table_id}`;

  try {
    if (!row_id) throw new Error("a_valid_row_id_must_be_provided_for_mutations");

    const payload = {
      appID: app_id,
      mutations: [
        {
          kind: "set-columns-in-row",
          tableName: table_id,
          rowID: row_id,
          columnValues: column_values,
        },
      ],
    };

    const response = await fetch("https://api.glideapp.io/api/function/mutateTables", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${api_key}` },
      body: JSON.stringify(payload),
    });

    if (!response.ok) throw new Error(`glide_v1_mutate_failed_with_status: ${response.status}`);
    return { success: true, status: response.status };
  } catch (error) {
    console.error("error_in_glide_v1_mutate:", error.message);
    throw error;
  }
}

// --- SECTION 2: BUSINESS LOGIC VALIDATORS ----------------------------------
//
// These are the reusable gates. Every endpoint — old and new — is composed from
// them, so the rules stay identical no matter which door a request came through.

/** Throws 404 if the voucher code is not present in Glide; else returns the row. */
async function voucher_exists(env, voucher_code) {
  let table_id = env.GLIDE_TABLE_ID;
  if (!table_id.startsWith("native-table-")) table_id = `native-table-${table_id}`;

  const sql_query = `SELECT * FROM "${table_id}" WHERE "${COLS.voucher_code}" = $1`;
  const fetched_rows = await glide_v1_read(env, sql_query, [voucher_code], 1);
  if (!fetched_rows || fetched_rows.length === 0) throw { status: 404, message: "voucher_not_found" };
  return fetched_rows[0];
}

/** Throws 400 if the voucher has not been activated by the patient. */
function voucher_activated(row_data) {
  if (!row_data[COLS.activated]) throw { status: 400, message: "voucher_not_activated" };
  return true;
}

/** Throws 409 if the voucher has already been redeemed. */
function is_redeemed(row_data) {
  if (is_true(row_data[COLS.redeemed])) {
    throw { status: 409, message: "voucher_already_redeemed" };
  }
  return true;
}

/** Throws 403 (with the season window attached) if the current UTC time is out of season. */
function expiry_check(row_data) {
  const start_date = new Date(row_data[COLS.season_active_from]);
  const end_date = new Date(row_data[COLS.season_expires_after]);
  const current_time = new Date();

  if (current_time < start_date) {
    throw {
      status: 403,
      message: "voucher_not_yet_valid",
      active_from: row_data[COLS.season_active_from],
      expires_after: row_data[COLS.season_expires_after],
    };
  }
  if (current_time > end_date) {
    throw {
      status: 403,
      message: "voucher_expired",
      active_from: row_data[COLS.season_active_from],
      expires_after: row_data[COLS.season_expires_after],
    };
  }
  return true;
}

/**
 * Glide hands booleans back as a real boolean, or as a string ("true"), or as an
 * empty cell for false. Spreadsheet imports can also produce "TRUE". Normalise
 * all of it — a case-sensitive check here would silently miss an uppercase flag
 * and, in the case of `reserved`, quietly disable the ODS lock.
 */
function is_true(value) {
  if (value === true) return true;
  if (typeof value === "string") return value.trim().toLowerCase() === "true";
  return false;
}

/** True when the voucher currently carries a reservation lock. */
function reservation_is_active(row_data) {
  return is_true(row_data[COLS.reserved]);
}

/**
 * Mutates the row to Redeemed, stamps the pharmacy and the redemption timestamp.
 *
 * Redeeming also clears the Reserved flag — a spent voucher is no longer being
 * held — but deliberately KEEPS the reservation detail (id, ODS, appointment) as
 * an audit trail of the booking that led to the jab.
 */
async function redeem(env, row_id, pharmacy_code) {
  if (!row_id) throw new Error("missing_internal_target_row_id");
  if (!pharmacy_code) throw new Error("missing_pharmacy_branch_identifier_code");

  const current_utc_time = new Date().toISOString();
  const update_payload = {
    [COLS.redeemed]: true,
    [COLS.redeemed_by_pharmacy]: pharmacy_code,
    [COLS.redeemed_at]: current_utc_time,
    [COLS.reserved]: false,
  };

  await glide_v2_update(env, row_id, update_payload);
  return {
    status: "success",
    code: 200,
    message: "voucher_successfully_redeemed",
    data: { redeemed_at: current_utc_time },
  };
}

/**
 * Locks the voucher to one pharmacy for a booking, moving it Activated -> Reserved.
 * Glide is the durable record of the hold; the Durable Object mirrors it for speed.
 */
async function reserve_voucher(env, row_id, reservation) {
  if (!row_id) throw new Error("missing_internal_target_row_id");

  const update_payload = {
    [COLS.reserved]: true,
    [COLS.reservation_id]: reservation.reservation_id,
    [COLS.reservation_ods_code]: reservation.ods_code,
    [COLS.reservation_expires_at]: reservation.reserved_until,
    [COLS.reservation_appointment_at]: reservation.appointment_date,
  };

  // Optional detail is only written when supplied. On a reschedule BeWell may send
  // just the new date, and omitting a field must leave it alone — not erase it.
  if (reservation.service != null) {
    update_payload[COLS.reservation_service] = reservation.service;
  }
  if (reservation.appointment_uuid != null) {
    update_payload[COLS.reservation_appointment_id] = reservation.appointment_uuid;
  }

  await glide_v2_update(env, row_id, update_payload);
  return {
    status: "success",
    code: 200,
    message: "voucher_successfully_reserved",
    data: {
      reservationId: reservation.reservation_id,
      reservedUntil: reservation.reserved_until,
      odsCode: reservation.ods_code,
      appointmentDate: reservation.appointment_date ?? null,
    },
  };
}

/**
 * Clears the reservation lock, reverting the voucher Reserved -> Activated so it
 * can be booked elsewhere. Used by /release and by the auto-release alarm.
 *
 * Goes through glide_v1_mutate, NOT the V2 PATCH: V2 drops empty values, so it can
 * set a cell but never empty one. Clearing is the whole job here.
 */
async function release_voucher(env, row_id) {
  if (!row_id) throw new Error("missing_internal_target_row_id");

  await glide_v1_mutate(env, row_id, {
    [COLS.reserved]: false,
    [COLS.reservation_id]: "",
    [COLS.reservation_ods_code]: "",
    [COLS.reservation_expires_at]: "",
    [COLS.reservation_service]: "",
    [COLS.reservation_appointment_at]: "",
    [COLS.reservation_appointment_id]: "",
  });

  return { success: true };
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
  // Validate, reserve, redeem and release for one code therefore never race.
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
    const input = await request.json();
    const { voucher_code, requested_action } = input;

    if (requested_action === "dev_wipe_memory") {
      await this.state.storage.deleteAll();
      return this.json_response({ status: "success", message: "DO_memory_wiped_to_zero_bytes" }, 200);
    }

    // Local SSD fast-path: a redeemed voucher leaves an is_spent note here so a
    // rapid second scan is rejected in ~2ms without waiting on Glide to sync.
    const locally_spent = await this.state.storage.get("is_spent");
    const row_data = await voucher_exists(this.env, voucher_code);

    // --- existing read-only helper endpoints (unchanged) ---

    if (requested_action === "check_existence_only") {
      return this.json_response({ status: "success", message: "voucher_exists", data: row_data }, 200);
    }

    if (requested_action === "check_activation_only") {
      voucher_activated(row_data);
      return this.json_response({ status: "success", message: "voucher_is_activated" }, 200);
    }

    if (requested_action === "check_redemption_only") {
      if (locally_spent) throw { status: 409, message: "voucher_already_redeemed" };
      is_redeemed(row_data);
      return this.json_response({ status: "success", message: "voucher_is_available_for_use" }, 200);
    }

    if (requested_action === "check_expiry_only") {
      expiry_check(row_data);
      return this.json_response({
        status: "success",
        message: "voucher_is_within_valid_season_dates",
        data: {
          active_from: row_data[COLS.season_active_from],
          expires_after: row_data[COLS.season_expires_after],
        },
      }, 200);
    }

    // --- booking lifecycle: validate -> reserve -> (redeem | release) ---

    if (requested_action === "check_eligibility_only") {
      return await this.check_eligibility(row_data, locally_spent);
    }

    if (requested_action === "execute_reservation") {
      return await this.execute_reservation(row_data, input, locally_spent);
    }

    if (requested_action === "execute_release") {
      return await this.execute_release(row_data, input, locally_spent);
    }

    if (requested_action === "execute_master_redemption") {
      if (locally_spent) throw { status: 409, message: "voucher_already_redeemed" };
      voucher_activated(row_data);
      is_redeemed(row_data);
      expiry_check(row_data);

      // Reservation is OPTIONAL — it is never a prerequisite for redeeming.
      // If the voucher is not reserved this is an ordinary walk-in and nothing
      // below changes. If it IS reserved, only the pharmacy holding the lock may
      // spend it, so a voucher booked at branch A cannot be redeemed at branch B.
      const reservation = await this.current_reservation(row_data);
      if (reservation) {
        // Fail closed. A voucher held with no ODS on record has no identifiable
        // holder, so nobody may spend it until the reservation is released. Our
        // own /reserve always writes an ODS, so this only guards against a
        // reservation written directly into Glide by some other workflow.
        if (!reservation.ods_code) {
          throw { status: 403, message: "voucher_reservation_ods_missing" };
        }
        if (reservation.ods_code !== input.pharmacy_code) {
          throw { status: 403, message: "voucher_reserved_for_another_pharmacy" };
        }
      }

      const database_row_id = row_data["$rowID"];
      const final_result = await redeem(this.env, database_row_id, input.pharmacy_code);

      // Spent: block instantly on any follow-up scan, drop the lock, and let the
      // cleanup alarm supersede any pending auto-release.
      await this.state.storage.put("is_spent", true);
      await this.state.storage.put("reservation", { active: false });
      await this.state.storage.setAlarm(Date.now() + DO_CLEANUP_DELAY_MS);

      return this.json_response(final_result, 200);
    }

    return this.json_response({ error: "unrecognized_internal_durable_action" }, 400);
  }

  /**
   * The voucher's current reservation, preferring this object's local mirror —
   * written the instant we reserve or release — over the Glide row, which can lag
   * a few seconds behind. Returns null when the voucher is not reserved.
   */
  async current_reservation(row_data) {
    const mirrored = await this.state.storage.get("reservation");
    if (mirrored) return mirrored.active ? mirrored : null;

    if (reservation_is_active(row_data)) {
      return {
        active: true,
        reservation_id: row_data[COLS.reservation_id] || null,
        ods_code: row_data[COLS.reservation_ods_code] || null,
        reserved_until: row_data[COLS.reservation_expires_at] || null,
      };
    }
    return null;
  }

  /**
   * POST /validate — read-only eligibility for a booking portal. Runs exactly the
   * same gates as the existing helper endpoints, then reports the reservation
   * state. It never locks anything.
   */
  async check_eligibility(row_data, locally_spent) {
    if (locally_spent) throw { status: 409, message: "voucher_already_redeemed" };
    voucher_activated(row_data);
    is_redeemed(row_data);
    expiry_check(row_data);

    const reservation = await this.current_reservation(row_data);

    return this.json_response({
      status: "success",
      message: "voucher_is_eligible",
      data: {
        activated: true,
        redeemed: false,
        reserved: Boolean(reservation),
        reservationId: reservation ? reservation.reservation_id : null,
        reservedOdsCode: reservation ? reservation.ods_code : null,
        reservedUntil: reservation ? reservation.reserved_until : null,
        active_from: row_data[COLS.season_active_from],
        expires_after: row_data[COLS.season_expires_after],
      },
    }, 200);
  }

  /**
   * POST /reserve — hold the voucher for one pharmacy's booking.
   *
   * A reservation sits between Activated and Redeemed, so every gate that guards
   * a redemption also guards a reservation: you cannot reserve a voucher that is
   * unknown, unactivated, already redeemed, out of season, or already reserved by
   * a different booking.
   */
  async execute_reservation(row_data, input, locally_spent) {
    if (locally_spent) throw { status: 409, message: "voucher_already_redeemed" };
    voucher_activated(row_data);
    is_redeemed(row_data);
    expiry_check(row_data);

    const appointment_time = new Date(input.appointment_date);
    if (Number.isNaN(appointment_time.getTime())) {
      throw { status: 422, message: "invalid_appointment_date" };
    }

    const existing_reservation = await this.current_reservation(row_data);
    if (existing_reservation) {
      // Re-reserving with the SAME reservationId is a reschedule: we update the
      // booking in place rather than creating a second reservation.
      const is_reschedule =
        Boolean(input.reservation_id) &&
        input.reservation_id === existing_reservation.reservation_id;

      if (!is_reschedule) throw { status: 409, message: "voucher_already_reserved" };
    }

    const reservation_id = input.reservation_id || crypto.randomUUID();
    const reserved_until_ms = appointment_time.getTime() + auto_release_buffer_ms(this.env);

    const reservation = {
      active: true,
      reservation_id,
      ods_code: input.pharmacy_code,
      reserved_until: new Date(reserved_until_ms).toISOString(),
      reserved_until_ms,
      voucher_code: input.voucher_code,
      service: input.service,
      appointment_date: appointment_time.toISOString(),
      appointment_uuid: input.appointment_uuid,
    };

    const final_result = await reserve_voucher(this.env, row_data["$rowID"], reservation);

    // Mirror locally (beats Glide's propagation lag) and arm the auto-release.
    await this.state.storage.put("reservation", reservation);
    await this.state.storage.setAlarm(reserved_until_ms);

    return this.json_response(final_result, 200);
  }

  /**
   * POST /release — cancellation or did-not-attend. Reverts Reserved -> Activated
   * so the voucher can be booked elsewhere.
   *
   * Two guards, exactly: (1) it must NOT already be redeemed, and (2) it must
   * actually BE reserved, under the reservation being released.
   */
  async execute_release(row_data, input, locally_spent) {
    if (locally_spent) throw { status: 409, message: "voucher_already_redeemed" };
    is_redeemed(row_data);

    const existing_reservation = await this.current_reservation(row_data);
    if (!existing_reservation) throw { status: 404, message: "reservation_not_found" };

    if (
      existing_reservation.reservation_id &&
      existing_reservation.reservation_id !== input.reservation_id
    ) {
      throw { status: 409, message: "reservation_mismatch" };
    }

    await release_voucher(this.env, row_data["$rowID"]);

    // Drop the lock locally; the pending auto-release alarm is replaced by a
    // short cleanup alarm so this object evaporates back to 0 bytes.
    await this.state.storage.put("reservation", { active: false });
    await this.state.storage.setAlarm(Date.now() + DO_CLEANUP_DELAY_MS);

    return this.json_response({
      status: "success",
      code: 200,
      message: "voucher_reservation_released",
      data: { voucher_code: input.voucher_code, reservationId: input.reservation_id },
    }, 200);
  }

  /**
   * Cloudflare's background timer. It does double duty:
   *   - after a redemption, it wipes the local is_spent cache; or
   *   - after an appointment passes with no redemption, it AUTO-RELEASES the
   *     reservation so a no-show never strands a voucher.
   * Either way the object ends at 0 bytes.
   */
  async alarm() {
    try {
      const is_spent = await this.state.storage.get("is_spent");
      if (is_spent) {
        await this.state.storage.deleteAll();
        return;
      }

      const reservation = await this.state.storage.get("reservation");
      if (reservation && reservation.active) {
        // Defensive: never release early.
        if (Date.now() < reservation.reserved_until_ms) {
          await this.state.storage.setAlarm(reservation.reserved_until_ms);
          return;
        }

        try {
          await this.auto_release(reservation);
        } catch (error) {
          console.error("auto_release_failed_will_retry:", error.message);
          // Retry shortly rather than silently stranding the lock.
          await this.state.storage.setAlarm(Date.now() + DO_CLEANUP_DELAY_MS);
          return;
        }
      }

      await this.state.storage.deleteAll();
    } catch (error) {
      console.error("critical_exception_during_durable_object_alarm:", error.message);
    }
  }

  /**
   * The appointment came and went with no redemption (a cancellation or no-show
   * BeWell never told us about). Revert the voucher to Activated.
   */
  async auto_release(reservation) {
    const row_data = await voucher_exists(this.env, reservation.voucher_code);

    // Never touch a voucher that has since been redeemed...
    if (is_true(row_data[COLS.redeemed])) return;

    // ...or one that has been released and re-reserved under a different booking.
    const current_reservation_id = row_data[COLS.reservation_id];
    if (current_reservation_id && current_reservation_id !== reservation.reservation_id) return;

    await release_voucher(this.env, row_data["$rowID"]);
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

    return this.json_response(error_response, operational_status);
  }

  json_response(body, status) {
    return new Response(JSON.stringify(body), {
      status,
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
 * keep their exact 422 error code, while new endpoints require what they actually
 * need. Adding an endpoint is a one-line change.
 */
const ROUTE_TABLE = {
  // --- existing pharmacy endpoints (contract unchanged) ---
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

  // --- booking lifecycle (BeWell) ---
  "/validate": {
    action: "check_eligibility_only",
    requires: ["voucher_code"],
    missing_error: "missing_required_voucher_code_parameter",
  },
  "/reserve": {
    action: "execute_reservation",
    requires: ["voucher_code", "pharmacy_code", "appointment_date"],
    missing_error: "missing_required_reserve_parameters",
  },
  "/release": {
    action: "execute_release",
    requires: ["voucher_code", "reservation_id"],
    missing_error: "missing_required_release_parameters",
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
    reservation_id: client_payload.reservationId ?? client_payload.reservation_id ?? null,
    service: client_payload.service ?? null,
    appointment_date: client_payload.appointmentDate ?? client_payload.appointment_date ?? null,
    appointment_uuid: client_payload.appointmentUuid ?? client_payload.appointment_uuid ?? null,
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

      // Derive the globally-unique shard for this voucher code and hand off. Every
      // action on one code lands on one object, so they queue instead of racing.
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
