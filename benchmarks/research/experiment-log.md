# Experiment Log

Immutable record of all benchmark runs with environment, commits, commands, and anomalies.

---

## Experiment `exp-001-pilot`
- **Date:** 2026-10-20
- **Git Commit:** `ac31b18`
- **Objective:** Pilot sanity run with pre-allocated 5-iteration batch looping (eliminating `% 5` modulo from the timed region) to calibrate iteration targets for steady-state 0.5–1.0s sample durations.
- **Workloads:** `backoff_deterministic`, `retry_policy_evaluation`
- **Rounds:** 3 rounds per language (counterbalanced execution order)
- **Status:** **Completed**
- **Output:** [benchmarks/results/exp-001-pilot/](../results/exp-001-pilot/)
- **Observations:** All pre-flight correctness checks passed across Rust, TypeScript, and Python. Batch looping successfully eliminated loop index overhead, establishing calibrated iteration targets (Rust: 200M/100M; TS: 20M/40M; Python: 6M/3M).

---

## Experiment `exp-001`
- **Date:** 2026-10-20
- **Git Commit:** `ac31b18`
- **Objective:** Production-grade baseline microbenchmark comparing pure in-process backoff and policy evaluation across Rust, TypeScript, and Python. Incorporates calibrated iteration counts (targeting 0.5–1.0s sample duration), modulo-free batch looping, `black_box(&config)` to prevent compiler specialization, and sink accumulation.
- **Workloads:** `backoff_deterministic`, `retry_policy_evaluation`
- **Iterations:** Calibrated per language (Rust: 200M/100M; TS: 20M/40M; Python: 6M/3M) $\times$ 5 rounds
- **Status:** **Completed**
- **Output:** [benchmarks/results/exp-001/](../results/exp-001/)
- **Key Results (Medians):**
  - Backoff Calculation: Rust 2.89 ns/op (578 ms sample) | TS 31.01 ns/op (620 ms sample) | Python 111.16 ns/op (667 ms sample)
  - Retry Policy Evaluation: Rust 5.90 ns/op (590 ms sample) | TS 14.11 ns/op (565 ms sample) | Python 253.00 ns/op (759 ms sample)

---

## Experiment `diff-001-baseline`
- **Date:** 2026-10-24 (recorded)
- **Git Commit:** `e618dfa`
- **Objective:** Establish baseline cross-language behavioral parity across all 5 implementations (`rust_direct`, `ts_native`, `ts_napi`, `py_native`, `py_pyo3`) before normalization using `run_differential.py`.
- **Checks:** 415 total checks (83 canonical vectors $\times$ 5 implementations)
- **Status:** **Completed** (Baseline divergences surfaced)
- **Output:** [benchmarks/results/diff-001-baseline/](../results/diff-001-baseline/)
- **Key Results & Anomalies:** `393/415` passed; **22 mismatches** across 3 failure classes plus 2 semantic ambiguities (`R04` `304 Not Modified` classification and `CB09` lazy `HALF_OPEN` state inspection): 14 exponent-overflow & 64-bit integer/float precision boundary mismatches (`B10, B12, B16–B18, B20`), 5 non-RFC `Retry-After` parsing leniencies (`R20–R22`), and 3 missing `HALF_OPEN` single-probe locks in Rust (`CB04`).

---

## Experiment `diff-002-normalized`
- **Date:** 2026-10-24 (recorded)
- **Git Commit:** `d211fb0`
- **Objective:** Verify cross-language behavioral parity after normalizing all 5 implementations to a unified specification.
- **Checks:** 405 normative checks (`81/81` per implementation: 15 backoff, 25 retry policy, 41 circuit-breaker steps) + 10 host numeric boundary checks (`5` Rust/Python/TS boundary checks)
- **Status:** **Completed**
- **Output:** [benchmarks/results/diff-002-normalized/](../results/diff-002-normalized/)
- **Key Results:** `405/405` normative checks passed (`0` failed); `10/10` host boundary checks preserved separately.

---

## Experiment `diff-003-audited`
- **Date:** 2026-10-24 (recorded)
- **Git Commit:** `d211fb0`
- **Objective:** Standards-audited differential verification adding RFC 9110 `Retry-After: "0"` handling (`0 ms` valid), exact cooldown boundaries (`t-1`, `t`, `t+1`), abandoned `HALF_OPEN` probe recovery (`release_probe()` + lease expiry), and all 4 jitter strategies (`none`, `full`, `equal`, `decorrelated`).
- **Checks:** 575 normative checks (`115/115` per implementation: 16 backoff, 12 jitter, 26 retry policy, 61 circuit-breaker steps) + 10 host numeric boundary checks
- **Status:** **Completed**
- **Output:** [benchmarks/results/diff-003-audited/](../results/diff-003-audited/)
- **Key Results:** `575/575` normative checks passed (`0` failed).

---

## Experiment `perf-001-microbenchmarks`
- **Date:** 2026-11-01
- **Git Commit:** `4b9df8a` (run) / `1a23719` (recorded)
- **Environment:** Windows 11 (`AMD64 Family 25 Model 68 Stepping 1`), `rustc 1.93.1`, Node `v22.20.0`, Python `3.14.0`
- **Objective:** 5-way core operation microbenchmark (`rust_direct`, `ts_native`, `ts_napi`, `py_native`, `py_pyo3`) across `backoff_deterministic`, `retry_policy_evaluation`, and `circuit_breaker_transitions`.
- **Rounds:** 5 counterbalanced rounds (`50,000` warmup iterations)
- **Status:** **Completed**
- **Output:** [benchmarks/results/perf-001-microbenchmarks/](../results/perf-001-microbenchmarks/)
- **Key Results & Anomalies:**
  - `backoff_deterministic`: `rust_direct` 3.21 ns | `ts_native` 45.38 ns | `ts_napi` 113.28 ns (`0.40x`) | `py_native` 552.94 ns | `py_pyo3` 95.07 ns (`5.82x` faster)
  - `retry_policy_evaluation`: `rust_direct` 7.17 ns | `ts_native` 24.26 ns | `ts_napi` 802.70 ns (`0.03x`) | `py_native` 429.85 ns | `py_pyo3` 424.83 ns (`1.01x`)
  - `circuit_breaker_transitions`: `ts_native` 29.02 ns | `ts_napi` 193.26 ns (`0.15x`) | `py_native` 1350.38 ns | `py_pyo3` 105.63 ns (`12.78x` faster)
  - **Anomaly:** Stack-allocated `cb` in `rust_direct` without per-call `black_box(&mut cb)` measured `0.38 ns/op` (`1.91 ns` per 5-step batch) because LLVM constant-propagated `cb.state` across the unrolled transition sequence; triggered `perf-001b-validation`.

---

## Experiment `perf-001b-validation`
- **Date:** 2026-11-01
- **Git Commit:** `59bf6ea` (recorded)
- **Environment:** Windows 11 AMD64, `rustc 1.93.1`, Node `v22.20.0`, Python `3.14.0`
- **Objective:** Bounded validation isolating `black_box(&mut cb)` Direct Rust circuit-breaker latency and measuring raw FFI `noop_native(i64) -> i64` round-trip overhead (`Node-API` vs `PyO3` GIL-held and GIL-released).
- **Rounds:** 5 rounds (`50,000` warmup iterations)
- **Status:** **Completed**
- **Output:** [benchmarks/results/perf-001b-validation/](../results/perf-001b-validation/)
- **Key Results:**
  - `rust_direct` `circuit_breaker_transitions` (with per-call `black_box(&mut cb)`): **2.03 ns/op** (`10.14 ns` per 5-step cycle; 493.1M ops/s)
  - Raw FFI `noop_native`: Node-API **32.46 ns** (30.81M/s) | PyO3 GIL-held **56.30 ns** (17.76M/s) | PyO3 GIL-released **102.54 ns** (+46.24 ns/call overhead)

---

## Experiment `perf-002-gil-concurrency`
- **Date:** 2026-11-01
- **Git Commit:** `68e7409` (recorded)
- **Environment:** Windows 11 AMD64 (16 CPUs), Python `3.14.0`
- **Objective:** Evaluate Python multi-threaded scaling across `1, 2, 4, 8` threads (`py_native`, `py_pyo3_gil_held`, `py_pyo3_gil_released`) on `backoff_concurrent` (400k ops/thread), `circuit_independent` (250k ops/thread), and `circuit_shared` (250k ops/thread).
- **Rounds:** 5 rounds synchronized via `threading.Barrier`
- **Status:** **Completed**
- **Output:** [benchmarks/results/perf-002-gil-concurrency/](../results/perf-002-gil-concurrency/)
- **Key Results:** Holding the GIL outperformed `py.allow_threads` across all workloads and thread counts (median paired ratios: **1.63x–8.96x** on `backoff_concurrent`, **2.01x–14.44x** on `circuit_independent`, and **1.86x–13.22x** on `circuit_shared`) and beat `py_native` by **8.13x–8.23x** (median) at 8 threads on circuit-breaker workloads (`9.84M` vs `1.20M ops/sec` independent; `9.53M` vs `1.17M ops/sec` shared). Releasing the GIL on nanosecond Rust calls caused severe OS mutex/condvar contention (`0.68M–0.97M ops/sec` median at 8 threads). Note: `benchmarks/results/perf-002-gil-concurrency/raw.csv` (Barrier-synchronized) is the authoritative dataset matching `exp-003-concurrency.png`, superseding an earlier unsynchronized preliminary table draft.

---

## Experiment `perf-003-end-to-end`
- **Date:** 2026-11-01
- **Git Commit:** `004d002` (recorded)
- **Environment:** Windows 11 AMD64, Node `v22.20.0`, Python `3.14.0`, local keep-alive HTTP server on `http://127.0.0.1:3099`
- **Objective:** Measure end-to-end API client throughput, tail latency (`P50`/`P95`/`P99`), CPU/1k reqs, and RSS memory across `ts_native`, `ts_napi`, `py_native`, and `py_pyo3` under 3 scenarios (`normal_200`, `intermittent_503_429`, `repeated_failures_cb`).
- **Rounds:** 5 counterbalanced rounds
- **Status:** **Completed**
- **Output:** [benchmarks/results/perf-003-end-to-end/](../results/perf-003-end-to-end/)
- **Key Results & Methodological Note:**
  - `normal_200`: I/O-bound parity (`1.07x` TS, `1.01x` Python)
  - `intermittent_503_429`: Timer-bound (`0.99x` TS due to 64 Hz Windows timer tick; `1.11x` Python with `-12%` CPU)
  - `repeated_failures_cb`: Pre-bound Rust breakers achieved **`2.10x`** (TS: `615,820` vs `293,000 req/s`) and **`4.21x`** (Python: `816,411` vs `193,714 req/s`).
  - **Confound Identified:** Native wrappers executed per-request URL parsing (`new URL()`/`urlparse()`) and `Map`/`dict` lookups while the FFI paths used pre-bound `NativeCircuitBreaker` instances; triggered `perf-003b-fair-fast-fail`.

---

## Experiment `perf-003b-fair-fast-fail`
- **Date:** 2026-11-01
- **Git Commit:** `9c277bb` (recorded)
- **Environment:** Windows 11 AMD64, Node `v22.20.0`, Python `3.14.0`
- **Objective:** Isolate the circuit-breaker implementation under `repeated_failures_cb` (`10,000` reqs/round, `20` warmup) by enforcing identical host URL parsing, circuit-key resolution, `Map`/`dict` lookup, and fallback construction across both native and Rust-backed paths (`--fair`).
- **Rounds:** 5 counterbalanced rounds
- **Status:** **Completed**
- **Output:** [benchmarks/results/perf-003b-fair-fast-fail/](../results/perf-003b-fair-fast-fail/)
- **Key Results:** Host throughput speedup collapsed to **`1.01x`** in TypeScript (`268,694` vs `265,618 req/s`) and **`0.97x`** in Python (`194,038` vs `200,889 req/s`), while CPU per 1,000 requests still dropped by **31%** (TS: `8.14` vs `11.86 ms`) and **18%** (Python: `4.38` vs `5.31 ms`). Confirms Amdahl's Law at the host/FFI boundary when URL parsing and domain-map routing remain in the host language.
