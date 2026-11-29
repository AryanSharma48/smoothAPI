# Empirical Findings & Data Analysis

This document synthesizes all correctness and performance experiments conducted on the SmoothAPI multi-language resilience architecture.

> **Research Integrity Standard:** All claims, tables, and charts in this document are derived from immutable experiment artifacts in [`benchmarks/results/`](../results/README.md). Every historical run (`exp-001`, `diff-001`..`diff-003`, `perf-001`, `perf-001b`, `perf-002`, `perf-003`) is preserved in full.
>
> **Scope Boundary (`v1.6.0`):** Multi-env API key rotation (`ApiKeyPool` / automatic quota failover), introduced in `v1.6.0` after the frozen benchmark runs, is implemented purely in the host TypeScript and Python SDKs without a shared Rust core/FFI path and is **out of scope** for this study.

---

## 1. Phase 0: Cross-Language Differential Verification (`diff-001` $\to$ `diff-003`)

Before benchmarking, we built a 5-implementation differential harness ([`benchmarks/scripts/run_differential.py`](../scripts/run_differential.py)) comparing `rust_direct`, `ts_native`, `ts_napi`, `py_native`, and `py_pyo3`.

| Experiment ID | Total Checks | Passed | Failed | Key Outcome |
|---|:---:|:---:|:---:|---|
| [`diff-001-baseline`](../results/diff-001-baseline/report.json) | 415 | 393 | **22** | Exposed 3 failure classes plus 2 semantic ambiguities (`R04`, `CB09`): 14 exponent-overflow & 64-bit int/float precision boundary mismatches (`B10, B12, B16–B18, B20`), 5 non-RFC `Retry-After` parsing leniencies (`R20–R22`), and 3 missing `HALF_OPEN` single-probe locks in Rust (`CB04`). |
| [`diff-002-normalized`](../results/diff-002-normalized/report.json) | 405 (+10 boundary) | 405 | **0** | Unified specification across all 5 implementations (`81` normative vectors per implementation). |
| [`diff-003-audited`](../results/diff-003-audited/report.json) | **575** (+10 boundary) | **575** | **0** | Corrected RFC 9110 `Retry-After: "0"` handling (`0 ms` valid), verified exact cooldown boundaries (`t-1`, `t`, `t+1`), added abandoned `HALF_OPEN` probe recovery (`release_probe()` + lease expiry), and verified all 4 jitter strategies (`115` normative vectors $\times$ 5 implementations + 5 numeric-boundary vectors). |

---

## 2. Experiment 1 (`perf-001` & `perf-001b`): Core Operation Microbenchmarks & FFI Boundary Cost

- **Data Sources:** [`benchmarks/results/perf-001-microbenchmarks/summary.json`](../results/perf-001-microbenchmarks/summary.json) & [`benchmarks/results/perf-001b-validation/summary.json`](../results/perf-001b-validation/summary.json)

### 2.1 Five-Implementation Microbenchmark Summary

| Operation | `rust_direct` | `ts_native` | `ts_napi` (Rust) | `py_native` | `py_pyo3` (Rust) | TS Speedup (`ts_napi` vs `ts_native`) | Python Speedup (`py_pyo3` vs `py_native`) |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| **`backoff_deterministic`** | **3.21 ns** (311.5M/s) | 45.38 ns (22.0M/s) | 113.28 ns (8.8M/s) | 552.94 ns (1.81M/s) | **95.07 ns** (10.5M/s) | **0.40x** (2.5x slower) | **5.82x faster** |
| **`retry_policy_evaluation`** | **7.17 ns** (139.6M/s) | 24.26 ns (41.2M/s) | 802.70 ns (1.25M/s) | 429.85 ns (2.33M/s) | **424.83 ns** (2.35M/s) | **0.03x** (33x slower) | **1.01x** (break-even) |
| **`circuit_breaker_transitions`** | **2.03 ns\*** (493.1M/s) | 29.02 ns (34.5M/s) | 193.26 ns (5.17M/s) | 1350.38 ns (0.74M/s) | **105.63 ns** (9.47M/s) | **0.15x** (6.7x slower) | **12.78x faster** |

*\*Note on `rust_direct` circuit-breaker latency:* In `perf-001`, stack-allocated `cb` without `black_box(&mut cb)` between the 5 unrolled steps measured `0.38 ns/op` (`1.91 ns` per 5-step batch) because LLVM constant-propagated `cb.state` across the known transition sequence. Wrapping `black_box(&mut cb)` around every method call in [`perf-001b-validation`](../results/perf-001b-validation/summary.json) established the true state-transition latency of **`2.03 ns/op`** (`10.14 ns` per 5-step cycle).

### 2.2 FFI Boundary Decomposition (`perf-001b-validation`)

| FFI Boundary Probe | Mean Latency (ns/call) | Throughput (ops/sec) | Interpretation |
|---|:---:|:---:|---|
| **Node-API `noop_native(i64) -> i64`** | **32.46 ns** | 30.81M | Floor cost of a 1-arg V8 $\to$ C ABI Node-API transition (already exceeds `ts_native` retry eval at `24.26 ns` and circuit breaker at `29.02 ns`). |
| **PyO3 `noop_native(i64) -> i64` (GIL held)** | **56.30 ns** | 17.76M | Floor cost of a 1-arg CPython $\to$ PyO3 call with the GIL held. |
| **PyO3 `noop_nogil(i64) -> i64` (GIL released)** | **102.54 ns** | 9.75M | Uncontended `py.allow_threads` adds **+46.24 ns/call** (+82% overhead) just to drop and reacquire the GIL. |

![Microbenchmark Latency](./figures/exp-002-latency.png)
![Microbenchmark Throughput](./figures/exp-002-throughput.png)
![Microbenchmark Speedup](./figures/exp-002-speedup.png)

---

## 3. Experiment 2 (`perf-002`): Python GIL Concurrency & Contention Analysis

- **Data Source:** [`benchmarks/results/perf-002-gil-concurrency/summary.json`](../results/perf-002-gil-concurrency/summary.json) & [`raw.csv`](../results/perf-002-gil-concurrency/raw.csv) *(Barrier-synchronized authoritative dataset matching `exp-003-concurrency.png`)*

| Workload | Threads | `py_native` Median (ops/sec) | `py_pyo3_gil_held` Median (ops/sec) | `py_pyo3_gil_released` Median (ops/sec) | Paired Ratio (`GIL-held` / `GIL-released`) |
|---|:---:|:---:|:---:|:---:|:---|
| **`backoff_concurrent`** | 1 | 0.85M | **4.81M** | 2.82M | `GIL-held` (**1.63x** median; `5.68x` vs `py_native`) |
| *(Stateless math)* | 2 | 1.48M | **6.18M** | 2.97M | `GIL-held` (**1.81x** median) |
| | 4 | 1.74M | **8.58M** | 2.17M | `GIL-held` (**3.97x** median) |
| | 8 | 1.78M | **8.97M** | 0.97M | `GIL-held` (**8.96x** median; **5.06x** vs `py_native`) |
| **`circuit_independent`** | 1 | 1.13M | **9.51M** | 4.74M | `GIL-held` (**2.01x** median; `8.33x` vs `py_native`) |
| *(Per-thread breaker)* | 2 | 1.18M | **9.84M** | 3.07M | `GIL-held` (**3.16x** median) |
| | 4 | 1.21M | **10.27M** | 1.66M | `GIL-held` (**6.20x** median) |
| | 8 | 1.20M | **9.84M** | 0.68M | `GIL-held` (**14.44x** median; **8.13x** vs `py_native`) |
| **`circuit_shared`** | 1 | 1.21M | **9.85M** | 5.30M | `GIL-held` (**1.86x** median; `8.14x` vs `py_native`) |
| *(Shared breaker)* | 2 | 1.22M | **10.08M** | 3.18M | `GIL-held` (**3.17x** median) |
| | 4 | 1.18M | **9.97M** | 1.68M | `GIL-held` (**5.94x** median) |
| | 8 | 1.17M | **9.53M** | 0.71M | `GIL-held` (**13.22x** median; **8.23x** vs `py_native`) |

### Key Mechanism
Releasing the GIL around a `2–3 ns` Rust operation is **counterproductive due to GIL contention**:
1. Dropping and immediately reacquiring the GIL every `~100 ns` forces worker threads into frequent OS mutex/condvar contention on CPython's GIL (`0.68M–0.97M ops/sec` median at 8 threads).
2. A plausible explanation for the sustained **`8.97M–10.27M ops/sec`** throughput when holding the GIL is that CPython amortizes thread scheduling across its `5 ms` `sys.getswitchinterval()` slice before checking GIL yield requests, avoiding per-call GIL transitions while naturally serializing access to shared Rust state.

![GIL Concurrency Scaling](./figures/exp-003-concurrency.png)

---

## 4. Experiment 3 (`perf-003`): End-to-End API Client Performance

- **Data Source:** [`benchmarks/results/perf-003-end-to-end/summary.json`](../results/perf-003-end-to-end/summary.json) & [`raw.csv`](../results/perf-003-end-to-end/raw.csv)

### 4.1 Complete End-to-End Summary Table (5 Counterbalanced Rounds)

| Scenario | Implementation | Throughput (`req/s` $\pm$ 95% CI) | `P50` (ms) | `P95` (ms) | `P99` (ms) | CPU / 1k Reqs (ms) | Memory RSS (MB) | Host Speedup Ratio |
|---|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| **1. `normal_200`** | `ts_native` | 1,650.6 $\pm$ 444.9 | 0.60 | 1.18 | 2.12 | 875.5 | 66.0 | 1.00x (TS baseline) |
| *(HTTP 200 Baseline)* | `ts_napi` (Rust) | **1,771.9 $\pm$ 440.2** | **0.57** | **1.01** | **1.76** | 945.0 | 65.6 | **1.07x** (Noise / I/O bound) |
| | `py_native` | 886.3 $\pm$ 182.2 | 1.11 | 1.64 | 2.05 | 1,078.1 | 46.8 | 1.00x (Py baseline) |
| | `py_pyo3` (Rust) | **893.7 $\pm$ 165.3** | **1.10** | **1.62** | **1.93** | **1,031.3** | 46.9 | **1.01x** (Noise / I/O bound) |
|---|---|---|:---:|:---:|:---:|:---:|:---:|:---:|
| **2. `intermittent_503_429`** | `ts_native` | 68.1 $\pm$ 0.8 | 15.44 | 16.30 | 16.71 | 2,173.6 | 68.2 | 1.00x (TS baseline) |
| *(1 Retry/Req: 503 & 429)* | `ts_napi` (Rust) | 67.2 $\pm$ 0.8 | 15.43 | 16.27 | 16.64 | **2,048.8** | 68.2 | **0.99x** (Timer bound) |
| | `py_native` | 311.5 $\pm$ 33.0 | 3.30 | 4.63 | 5.14 | 2,225.0 | 47.5 | 1.00x (Py baseline) |
| | `py_pyo3` (Rust) | **344.5 $\pm$ 24.8** | **2.98** | **4.19** | **4.87** | **1,962.5** | 47.5 | **1.11x** (+11% RPS, -12% CPU) |
|---|---|---|:---:|:---:|:---:|:---:|:---:|:---:|
| **3. `repeated_failures_cb`** | `ts_native` | 293,000 $\pm$ 32,354 | 0.0020 | 0.0046 | 0.0083 | 7.84 | 62.5 | 1.00x (TS baseline) |
| *(Circuit Breaker Fast-Fail)* | `ts_napi` (Rust) | **615,820 $\pm$ 92,800** | **0.0007** | **0.0014** | **0.0027** | **3.76** | **61.2** | **2.10x faster** (-52% CPU) |
| | `py_native` | 193,714 $\pm$ 7,598 | 0.0039 | 0.0078 | 0.0090 | 5.00 | 47.2 | 1.00x (Py baseline) |
| | `py_pyo3` (Rust) | **816,411 $\pm$ 87,208** | **0.0006** | **0.0010** | **0.0013** | **1.56** | **47.1** | **4.21x faster** (-69% CPU) |

### 4.2 End-to-End Visualizations

![End-to-End Throughput](./figures/exp-004-throughput.png)
![End-to-End Latency Percentiles](./figures/exp-004-latency.png)
![End-to-End CPU & Memory Consumption](./figures/exp-004-cpu-memory.png)
![Relative Speedup: Microbenchmarks vs End-to-End](./figures/exp-004-speedup.png)

---

## 5. Experiment 3b (`perf-003b-fair-fast-fail`): Isolating Pre-Breaker Host Work vs. Rust Circuit Breaker

- **Data Source:** [`benchmarks/results/perf-003b-fair-fast-fail/summary.json`](../results/perf-003b-fair-fast-fail/summary.json) & [`raw.csv`](../results/perf-003b-fair-fast-fail/raw.csv)

### 5.1 Why `perf-003b` Was Necessary
In `perf-003`, the native packages (`createSmoothFetch` and `@smooth_api`) performed per-request URL parsing (`new URL()` in TS, `urlparse()` in Python), partition-key resolution, and `Map`/`dict` lookups before checking the circuit breaker, while the Rust-backed wrappers (`ts_napi`, `py_pyo3`) invoked a pre-bound `NativeCircuitBreaker` directly.

In `perf-003b-fair-fast-fail`, both Native and Rust-backed paths perform **identical** URL parsing, key extraction, `Map`/`dict` lookups, metadata handling, and fallback construction, differing *only* in the underlying circuit-breaker implementation.

### 5.2 Comparison: Unmatched Pre-Work (`perf-003`) vs. Fair Equal Path (`perf-003b`)

| Implementation | `perf-003` Throughput (`req/s`) | `perf-003b` Fair Throughput (`req/s` $\pm$ 95% CI) | `perf-003b` `P50` (µs) | `perf-003b` `P95` (µs) | `perf-003b` `P99` (µs) | `perf-003b` CPU / 1k Reqs (ms) | `perf-003` Speedup | `perf-003b` Fair Speedup |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| **`ts_native`** | 293,000 | 265,618 $\pm$ 28,807 | 2.2 | 4.9 | 9.1 | 11.86 | 1.00x | 1.00x |
| **`ts_napi` (Rust)** | 615,820 | **268,694 $\pm$ 16,434** | **2.3** | **4.9** | **8.3** | **8.14** | 2.10x | **1.01x** (-31% CPU) |
| **`py_native`** | 193,714 | **200,889 $\pm$ 5,529** | **3.9** | **7.5** | **9.0** | 5.31 | 1.00x | 1.00x |
| **`py_pyo3` (Rust)** | 816,411 | 194,038 $\pm$ 11,566 | **3.9** | 7.6 | 9.5 | **4.38** | 4.21x | **0.97x** (-18% CPU) |

![Fair Circuit-Breaker Fast-Fail Comparison](./figures/exp-004b-fair-fast-fail.png)

---

## 6. Synthesis of Findings Across All Experiments

1. **Regime 1: Healthy I/O-Bound Traffic (`normal_200`):**
   - Loopback HTTP round-trips cost `~570 µs` in Node.js and `~1,100 µs` in Python. Resilience logic (`0.03–1.35 µs`) is `< 0.12%` of request latency, yielding **1.07x** (TS) and **1.01x** (Python) end-to-end parity.

2. **Regime 2: Intermittent Failures & OS Timer Granularity (`intermittent_503_429`):**
   - Retry sleeps and OS timer granularity (`15.625 ms` 64 Hz Windows clock tick when Node.js clamps `setTimeout(fn, 0)` to `1 ms`) dominate wall-clock time (`0.99x` in TS; `1.11x` in Python).

3. **Regime 3: Circuit-Breaker Fast-Fail (`perf-003` vs. `perf-003b`): Amdahl's Law at the Host/FFI Boundary:**
   - **Controlled Replacement (`perf-003b`):** When the host language still executes per-request URL parsing (`new URL()` in V8 takes `~2.0 µs`; `urllib.parse.urlparse()` + `RLock` + `dict` lookup in Python takes `~3.8 µs`) before calling the Rust circuit breaker, **the throughput speedup collapses to `1.01x` in TypeScript and `0.97x` in Python** (though CPU time per 1,000 requests still drops by **31%** in TS and **18%** in Python).
   - **Pre-Bound / Coarser-Grained Fast-Fail (`perf-003`):** The `2.10x` (TS) and `4.21x` (Python) speedups in `perf-003` occurred because pre-binding the circuit breaker bypassed per-call host URL parsing and `Map`/`dict` lookups, reducing `P50` fast-fail latency from `2.2–3.9 µs` down to `0.6–0.7 µs`.
   - **Architectural Lesson:** Swapping a fine-grained leaf data structure (`CircuitEntry`) for a Rust FFI object while leaving URL parsing and routing maps in the host language yields zero wall-clock throughput gain due to Amdahl's Law. To capture native fast-fail speedups, either pre-bind circuit breakers per endpoint or move key extraction and domain-map routing across the FFI boundary into a single coarse-grained Rust call.

---

## 7. Exploratory Engineering Data: Artifact Size & Cold-Start Latency

Measured across 15 fresh subprocess invocations (after 2 warmup runs, with Student-$t$ 95% CIs, $df = 14$) on the Windows 11 AMD64 workstation (`Node.js v22.20.0`, `CPython 3.14.0`). Comparisons are grouped by equivalent entrypoint scope (`21.85 KiB` across 4 `.rs` files in `core/rust/src` is omitted from binary-size rows because it is uncompiled source):

| Scope / Entrypoint | Artifact Type | Footprint on Disk | Cold-Start Load Latency (Mean $\pm$ 95% CI) | Median (ms) |
|---|---|---|:---:|:---:|
| **Core JS vs. Node-API Extension** | | | | |
| Native TS (`packages/smooth-api-ts/dist/*.js`) | Compiled JS (`28.78 KiB` core; `39.97 KiB` total) | `39.97 KiB` (`40,928 B`) | `9.62 ± 0.30 ms` (`import()`) | `9.44 ms` |
| Node-API Binding (`bindings/node`) | Native `.node` DLL (`win32-x64-msvc`) | `262.00 KiB` (`268,288 B`) | **`4.61 ± 0.17 ms`** (`require()`) | **`4.66 ms`** |
| **Core Python Resilience vs. Standalone PyO3** | | | | |
| Native Python Core (`config` + `utils` + `state`) | Pure Python (`20.51 KiB`, no HTTP adapters) | `20.51 KiB` (`21,003 B`) | `102.02 ± 1.76 ms` | `101.95 ms` |
| Standalone PyO3 (`smoothapi_rs.pyd` + `__init__.py`) | Native `.pyd` C-ext + shim | `291.63 KiB` (`298,627 B`) | **`2.21 ± 0.20 ms`** | **`2.10 ms`** |
| **Complete Public Python SDK Entrypoint** | | | | |
| Native Python SDK (`import smooth_api`) | Full package + HTTP transports (`requests`/`httpx`/`aiohttp`) | `65.65 KiB` (`67,226 B` `.py`) | `619.96 ± 9.59 ms` | `615.40 ms` |
| Python SDK + PyO3 (`import smooth_api, smoothapi_rs`) | Full package + `.pyd` extension | `65.65 KiB` `.py` + `291.63 KiB` `.pyd` | `633.91 ± 12.40 ms` | `626.18 ms` |

- **Observation:** Both compiled Rust FFI artifacts remain under `300 KiB` and load standalone in `2.1–4.7 ms`. In Python, the `~620 ms` full-SDK import time is dominated by eager imports of third-party HTTP libraries (`requests`, `httpx`, `aiohttp`); adding `smoothapi_rs.pyd` adds only `~11–14 ms` on top of the full SDK. The practical trade-off is cross-platform CI packaging (`cibuildwheel` and multi-target `.node` prebuilds) rather than startup latency or disk footprint.

---

## 8. Final Architectural Recommendations for SmoothAPI

1. **Primary Value of Shared Rust Core:** Verifiable cross-language behavioral parity (`575/575` differential checks across 5 implementations, eliminating 22 subtle bugs found in `diff-001`) rather than drop-in leaf-function speedups in I/O-bound clients.
2. **Coarse-Grained Boundary Design (`perf-003` vs `perf-003b`):** Do not cross FFI solely for a `2–3 ns` leaf check after spending `2,000–3,800 ns` parsing URLs in JS/Python. Either bind a `NativeCircuitBreaker` per client endpoint (`perf-003`, achieving `2.10x–4.21x` fast-fail throughput) or move the domain-keyed registry into Rust.
3. **Keep the GIL Held for Fine-Grained PyO3 Methods (`perf-002`):** Never wrap sub-microsecond Rust methods in `py.allow_threads`; holding the GIL avoids the `+46.24 ns` uncontended transition penalty and prevents `10x–13x` multi-threaded GIL thrashing.
