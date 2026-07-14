import { env, SELF, runInDurableObject } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

/**
 * The whole FC2Y lifecycle, exercised against the REAL worker and the REAL
 * Durable Object running in Cloudflare's runtime. Only Glide is faked — every
 * outbound call is intercepted and served from a stateful in-memory table, so
 * reads reflect prior writes exactly as they would in production.
 */

const API_KEY = "test_key_12345";
const IN_SEASON_FROM = "2020-01-01T00:00:00.000Z";
const IN_SEASON_UNTIL = "2099-12-31T23:59:59.000Z";

/** The fake Glide table. Reset before every test. */
let TABLE = [];

function make_voucher(overrides = {}) {
  return {
    $rowID: "row-1",
    ucdcA: "fc26-abcd-1234", // stored lowercase+trimmed, as Glide will hold it
    PRjtB: "true", // activated
    YsmfI: "", // not redeemed
    P5Ba6: IN_SEASON_FROM,
    TACyQ: IN_SEASON_UNTIL,
    EbhPG: "", // not reserved
    ...overrides,
  };
}

function row() {
  return TABLE[0];
}

async function api(path, body, token = API_KEY) {
  return SELF.fetch(`https://flu-clinic.test${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const as_json = (body) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

beforeAll(async () => {
  await env.AUTH_KEYS.put(API_KEY, "test-provider-identity");

  // Stand in for Glide. The test runs inside the same Workers isolate as the
  // worker and its Durable Object, so patching the global fetch intercepts every
  // outbound call either of them makes. Anything unexpected throws loudly.
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;

    // --- Glide V1: SQL read by voucher code ---
    if (url === "https://api.glideapp.io/api/function/queryTables") {
      const payload = JSON.parse(init.body);
      const code = (payload.queries[0].params ?? [])[0];
      const found = TABLE.find((r) => r.ucdcA === code);
      return as_json([{ rows: found ? [found] : [] }]);
    }

    // --- Glide mutation endpoint (set-columns-in-row). THIS one honours "" as
    //     "empty this cell", which is why a release has to go through it. ---
    if (url === "https://api.glideapp.io/api/function/mutateTables") {
      const { mutations } = JSON.parse(init.body);
      for (const mutation of mutations) {
        const target = TABLE.find((r) => r.$rowID === mutation.rowID);
        Object.assign(target, mutation.columnValues);
      }
      return as_json({ ok: true });
    }

    // --- Glide V2: PATCH by row id. Sets values cheaply, but SILENTLY IGNORES ""
    //     and null — so it can set a cell and never empty one. That is real
    //     production behaviour, and a naive overwrite here previously let a genuine
    //     bug through: a release appeared to clear the row locally while leaving the
    //     reservation stranded in the live table. ---
    if (url.startsWith("https://api.glideapps.com/tables/")) {
      const row_id = url.split("/").pop();
      const target = TABLE.find((r) => r.$rowID === row_id);

      for (const [column, value] of Object.entries(JSON.parse(init.body))) {
        if (value === "" || value === null) continue;
        target[column] = value;
      }
      return as_json({ ok: true });
    }

    throw new Error(`unexpected outbound fetch: ${url}`);
  };
});

beforeEach(async () => {
  TABLE = [make_voucher()];

  // Durable Objects survive between tests, so a redemption in one test would
  // leave its is_spent note behind and 409 the next. Wipe the object back to 0
  // bytes using the product's own /dev_wipe utility — the same reset the QA
  // Apps Script performs against the live API.
  await api("/dev_wipe", { voucher_code: "fc26-abcd-1234", pharmacy_code: "TEST-RESET" });
});

// ---------------------------------------------------------------------------

describe("edge router (unchanged contract)", () => {
  it("rejects non-POST with 405", async () => {
    const res = await SELF.fetch("https://flu-clinic.test/redeem", { method: "GET" });
    expect(res.status).toBe(405);
  });

  it("rejects a missing bearer token with 401", async () => {
    const res = await SELF.fetch("https://flu-clinic.test/redeem", { method: "POST" });
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("missing_or_malformed_bearer_auth_header");
  });

  it("rejects an unknown api key with 401", async () => {
    const res = await api("/redeem", { voucher_code: "x", pharmacy_code: "y" }, "hacker_key");
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("unauthorized_api_access_credential_token");
  });

  it("rejects an unknown path with 404", async () => {
    const res = await api("/redeemer", { voucher_code: "x", pharmacy_code: "y" });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("requested_api_endpoint_resource_not_found");
  });

  it("rejects a missing pharmacy_code with the original 422 code", async () => {
    const res = await api("/redeem", { voucher_code: "fc26-abcd-1234" });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe(
      "missing_required_voucher_code_or_pharmacy_code_parameters",
    );
  });
});

describe("sanitisation", () => {
  it("finds the voucher despite whitespace and mixed casing", async () => {
    const res = await api("/redeem", {
      voucher_code: "   FC26-AbCd-1234  ",
      pharmacy_code: " tul218 ",
    });
    expect(res.status).toBe(200);
    expect(row().YsmfI).toBe(true);
    // the pharmacy code is normalised to uppercase on the way in
    expect(row().Ng3Pu).toBe("TUL218");
  });

  it("accepts BeWell's parameter names as aliases", async () => {
    const res = await api("/validate", { redemption_code: "FC26-ABCD-1234" });
    expect(res.status).toBe(200);
    expect((await res.json()).message).toBe("voucher_is_eligible");
  });
});

describe("existing business rules (must not regress)", () => {
  it("404s an unknown voucher", async () => {
    const res = await api("/redeem", { voucher_code: "nope", pharmacy_code: "TUL218" });
    expect(res.status).toBe(404);
    expect((await res.json()).details).toBe("voucher_not_found");
  });

  it("400s an unactivated voucher", async () => {
    TABLE = [make_voucher({ PRjtB: "" })];
    const res = await api("/redeem", { voucher_code: "fc26-abcd-1234", pharmacy_code: "TUL218" });
    expect(res.status).toBe(400);
    expect((await res.json()).details).toBe("voucher_not_activated");
  });

  it("409s an already-redeemed voucher", async () => {
    TABLE = [make_voucher({ YsmfI: "true" })];
    const res = await api("/redeem", { voucher_code: "fc26-abcd-1234", pharmacy_code: "TUL218" });
    expect(res.status).toBe(409);
    expect((await res.json()).details).toBe("voucher_already_redeemed");
  });

  it("403s an out-of-season voucher and attaches the dates", async () => {
    TABLE = [make_voucher({ TACyQ: "2021-01-01T00:00:00.000Z" })];
    const res = await api("/redeem", { voucher_code: "fc26-abcd-1234", pharmacy_code: "TUL218" });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.details).toBe("voucher_expired");
    expect(body.expires_after).toBe("2021-01-01T00:00:00.000Z");
  });

  it("blocks a double-spend on the second scan", async () => {
    const first = await api("/redeem", { voucher_code: "fc26-abcd-1234", pharmacy_code: "TUL218" });
    expect(first.status).toBe(200);

    const second = await api("/redeem", { voucher_code: "fc26-abcd-1234", pharmacy_code: "TUL218" });
    expect(second.status).toBe(409);
    expect((await second.json()).details).toBe("voucher_already_redeemed");
  });

  it("survives 20 simultaneous scans of the same code with exactly one winner", async () => {
    const scans = Array.from({ length: 20 }, () =>
      api("/redeem", { voucher_code: "fc26-abcd-1234", pharmacy_code: "TUL218" }),
    );
    const results = await Promise.all(scans);
    const codes = results.map((r) => r.status);

    expect(codes.filter((c) => c === 200)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(19);
  });
});

describe("walk-in redemption (reservation is NOT required)", () => {
  it("redeems an unreserved voucher at any pharmacy, exactly as before", async () => {
    expect(row().EbhPG).toBe(""); // never reserved

    const res = await api("/redeem", { voucher_code: "fc26-abcd-1234", pharmacy_code: "ANY999" });
    expect(res.status).toBe(200);
    expect((await res.json()).message).toBe("voucher_successfully_redeemed");
    expect(row().YsmfI).toBe(true);
    expect(row().Ng3Pu).toBe("ANY999");
  });
});

describe("/validate", () => {
  it("reports an eligible, unreserved voucher", async () => {
    const res = await api("/validate", { voucher_code: "fc26-abcd-1234" });
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.message).toBe("voucher_is_eligible");
    expect(body.data.activated).toBe(true);
    expect(body.data.redeemed).toBe(false);
    expect(body.data.reserved).toBe(false);
  });

  it("reports the lock once the voucher is reserved", async () => {
    await api("/reserve", {
      redemption_code: "fc26-abcd-1234",
      odsCode: "TUL218",
      appointmentDate: "2099-01-15T10:00:00.000Z",
    });

    const res = await api("/validate", { voucher_code: "fc26-abcd-1234" });
    const body = await res.json();
    expect(body.data.reserved).toBe(true);
    expect(body.data.reservedOdsCode).toBe("TUL218");
  });

  it("never locks anything", async () => {
    await api("/validate", { voucher_code: "fc26-abcd-1234" });
    expect(row().EbhPG).toBe("");
  });
});

describe("/reserve", () => {
  const booking = {
    redemption_code: "fc26-abcd-1234",
    odsCode: "TUL218",
    service: "Flu vaccination",
    appointmentDate: "2099-01-15T10:00:00.000Z",
    appointmentUuid: "appt-abc",
  };

  it("locks the voucher and returns a reservationId + reservedUntil", async () => {
    const res = await api("/reserve", booking);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.message).toBe("voucher_successfully_reserved");
    expect(body.data.reservationId).toBeTruthy();
    expect(body.data.odsCode).toBe("TUL218");

    // reservedUntil = appointment + the 120-minute buffer
    expect(body.data.reservedUntil).toBe("2099-01-15T12:00:00.000Z");

    // Glide now reflects the hold
    expect(row().EbhPG).toBe(true);
    expect(row().N0NHK).toBe("TUL218");
    expect(row().s08CS).toBe("Flu vaccination");
    expect(row().gwS5p).toBe("appt-abc");
  });

  it("reschedules in place when the same reservationId is sent again", async () => {
    const first = await (await api("/reserve", booking)).json();
    const reservation_id = first.data.reservationId;

    const second = await api("/reserve", {
      ...booking,
      reservationId: reservation_id,
      appointmentDate: "2099-02-20T09:00:00.000Z",
    });
    expect(second.status).toBe(200);

    const body = await second.json();
    expect(body.data.reservationId).toBe(reservation_id); // same booking, not a duplicate
    expect(body.data.reservedUntil).toBe("2099-02-20T11:00:00.000Z"); // moved
    expect(row()["8ewhF"]).toBe(reservation_id);
  });

  it("409s when a different booking tries to reserve it", async () => {
    await api("/reserve", booking);

    const res = await api("/reserve", { ...booking, odsCode: "FWE23" });
    expect(res.status).toBe(409);
    expect((await res.json()).details).toBe("voucher_already_reserved");
  });

  it("refuses to reserve a redeemed voucher", async () => {
    await api("/redeem", { voucher_code: "fc26-abcd-1234", pharmacy_code: "TUL218" });

    const res = await api("/reserve", booking);
    expect(res.status).toBe(409);
    expect((await res.json()).details).toBe("voucher_already_redeemed");
  });

  it("refuses to reserve an unactivated voucher", async () => {
    TABLE = [make_voucher({ PRjtB: "" })];
    const res = await api("/reserve", booking);
    expect(res.status).toBe(400);
    expect((await res.json()).details).toBe("voucher_not_activated");
  });

  it("refuses to reserve an out-of-season voucher", async () => {
    TABLE = [make_voucher({ TACyQ: "2021-01-01T00:00:00.000Z" })];
    const res = await api("/reserve", booking);
    expect(res.status).toBe(403);
    expect((await res.json()).details).toBe("voucher_expired");
  });

  it("422s a missing appointmentDate", async () => {
    const res = await api("/reserve", { redemption_code: "fc26-abcd-1234", odsCode: "TUL218" });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe("missing_required_reserve_parameters");
  });
});

describe("the ODS lock on /redeem", () => {
  const booking = {
    redemption_code: "fc26-abcd-1234",
    odsCode: "TUL218",
    appointmentDate: "2099-01-15T10:00:00.000Z",
  };

  it("blocks a DIFFERENT pharmacy from redeeming a reserved voucher", async () => {
    await api("/reserve", booking);

    const res = await api("/redeem", { voucher_code: "fc26-abcd-1234", pharmacy_code: "FWE23" });
    expect(res.status).toBe(403);
    expect((await res.json()).details).toBe("voucher_reserved_for_another_pharmacy");

    expect(row().YsmfI).toBe(""); // untouched — no double-spend, no wrong-branch spend
  });

  it("lets the RESERVING pharmacy redeem, and clears the Reserved flag", async () => {
    await api("/reserve", booking);

    const res = await api("/redeem", { voucher_code: "fc26-abcd-1234", pharmacy_code: "TUL218" });
    expect(res.status).toBe(200);

    expect(row().YsmfI).toBe(true);
    expect(row().EbhPG).toBe(false); // no longer held
    expect(row()["8ewhF"]).toBeTruthy(); // reservation kept as an audit trail
  });

  // A reservation written straight into Glide by some other workflow can lack an
  // ODS code. There is then no identifiable holder, so we fail CLOSED: nobody may
  // spend it until it is released.
  describe("a reservation with no ODS on record", () => {
    beforeEach(() => {
      TABLE = [
        make_voucher({ EbhPG: "true", "8ewhF": "glide-made-reservation", N0NHK: "" }),
      ];
    });

    it("blocks redemption instead of letting anyone spend it", async () => {
      const res = await api("/redeem", { voucher_code: "fc26-abcd-1234", pharmacy_code: "TUL218" });
      expect(res.status).toBe(403);
      expect((await res.json()).details).toBe("voucher_reservation_ods_missing");
      expect(row().YsmfI).toBe(""); // untouched
    });

    it("can still be released, which is the way to free it", async () => {
      const res = await api("/release", {
        code: "fc26-abcd-1234",
        reservationId: "glide-made-reservation",
      });
      expect(res.status).toBe(200);
      expect(row().EbhPG).toBe(false);

      // ...and once freed, it redeems normally again
      const redeemed = await api("/redeem", {
        voucher_code: "fc26-abcd-1234",
        pharmacy_code: "TUL218",
      });
      expect(redeemed.status).toBe(200);
    });
  });
});

describe("/release", () => {
  const booking = {
    redemption_code: "fc26-abcd-1234",
    odsCode: "TUL218",
    appointmentDate: "2099-01-15T10:00:00.000Z",
  };

  it("reverts a reserved voucher to Activated so it can be booked elsewhere", async () => {
    const reserved = await (await api("/reserve", booking)).json();

    const res = await api("/release", {
      code: "fc26-abcd-1234",
      odsCode: "TUL218",
      reservationId: reserved.data.reservationId,
    });
    expect(res.status).toBe(200);
    expect((await res.json()).message).toBe("voucher_reservation_released");

    expect(row().EbhPG).toBe(false);
    expect(row().N0NHK).toBe("");
    expect(row()["8ewhF"]).toBe("");

    // and it is immediately re-reservable by a different pharmacy
    const rebooked = await api("/reserve", { ...booking, odsCode: "FWE23" });
    expect(rebooked.status).toBe(200);
  });

  it("refuses to release a voucher that was never reserved", async () => {
    const res = await api("/release", {
      code: "fc26-abcd-1234",
      reservationId: "does-not-exist",
    });
    expect(res.status).toBe(404);
    expect((await res.json()).details).toBe("reservation_not_found");
  });

  it("refuses to release with the wrong reservationId", async () => {
    await api("/reserve", booking);

    const res = await api("/release", {
      code: "fc26-abcd-1234",
      reservationId: "somebody-elses-booking",
    });
    expect(res.status).toBe(409);
    expect((await res.json()).details).toBe("reservation_mismatch");
  });

  it("refuses to release a voucher that has already been redeemed", async () => {
    const reserved = await (await api("/reserve", booking)).json();
    await api("/redeem", { voucher_code: "fc26-abcd-1234", pharmacy_code: "TUL218" });

    const res = await api("/release", {
      code: "fc26-abcd-1234",
      reservationId: reserved.data.reservationId,
    });
    expect(res.status).toBe(409);
    expect((await res.json()).details).toBe("voucher_already_redeemed");
  });
});

describe("auto-release (the no-show safety net)", () => {
  it("frees a reservation whose appointment passed without a redemption", async () => {
    // an appointment already in the past -> reservedUntil is already behind us
    await api("/reserve", {
      redemption_code: "fc26-abcd-1234",
      odsCode: "TUL218",
      appointmentDate: "2020-06-01T10:00:00.000Z",
    });
    expect(row().EbhPG).toBe(true);

    // fire the Durable Object's alarm exactly as Cloudflare would
    const stub = env.VOUCHER_DO.get(env.VOUCHER_DO.idFromName("fc26-abcd-1234"));
    await runInDurableObject(stub, (instance) => instance.alarm());

    expect(row().EbhPG).toBe(false);
    expect(row().N0NHK).toBe("");
    expect(row().YsmfI).toBe(""); // still unredeemed — it is simply free again
  });

  it("does not touch a voucher that was redeemed before the alarm fired", async () => {
    // a real booking is in the FUTURE, so the auto-release alarm is still pending
    // when the patient turns up and the pharmacist redeems.
    await api("/reserve", {
      redemption_code: "fc26-abcd-1234",
      odsCode: "TUL218",
      appointmentDate: "2099-06-01T10:00:00.000Z",
    });
    await api("/redeem", { voucher_code: "fc26-abcd-1234", pharmacy_code: "TUL218" });

    const stub = env.VOUCHER_DO.get(env.VOUCHER_DO.idFromName("fc26-abcd-1234"));
    await runInDurableObject(stub, (instance) => instance.alarm());

    expect(row().YsmfI).toBe(true); // redemption stands
    expect(row()["8ewhF"]).toBeTruthy(); // audit trail intact
  });
});
