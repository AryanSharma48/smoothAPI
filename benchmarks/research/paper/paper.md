# Evaluating a Shared Rust-Based Resilience Engine Across TypeScript and Python: FFI Overhead, GIL Concurrency, and Behavioral Equivalence

**Author:** Aryan Sharma (SmoothAPI Research)  
**Repository:** `smooth-api` (`core/rust`, `bindings/node`, `bindings/python`, `packages/smooth-api-ts`, `packages/smooth-api-py`)  
**Artifact & Benchmark Freeze:** `diff-001`–`diff-003`, `perf-001`–`perf-003b` (November 2026)

---

## Abstract

Teams maintaining API resilience SDKs in both TypeScript and Python often face behavioral drift when backoff, jitter, `Retry-After` parsing, and circuit breakers are implemented independently in each language. Exposing a shared Rust engine through Foreign Function Interface (FFI) bindings (`Node-API` and `PyO3`) promises uniform semantics and native execution speed, yet crossing the FFI boundary introduces marshaling, runtime-transition, and lock-contention overhead.

We evaluate **SmoothAPI** across five matched implementations: Direct Rust (`rust_direct`), Native TypeScript (`ts_native`), TypeScript calling Rust via Node-API (`ts_napi`), Native Python (`py_native`), and Python calling Rust via PyO3 (`py_pyo3`). Using a 120-vector differential suite, microbenchmarks guarded against LLVM constant propagation, multi-threaded Python runs (1–8 threads), and a keep-alive HTTP client across three traffic regimes, we demonstrate a central architectural result: a shared native core improves cross-language behavioral consistency, while its performance value depends on host-runtime overhead, operation granularity, concurrency semantics, and FFI boundary placement.

Specifically, differential testing uncovered 22 baseline mismatches and 2 semantic ambiguities before reaching 575/575 normative parity. At runtime, `Node-API` trails V8 TurboFan across all single-call operations, whereas `PyO3` outpaces CPython 3.14 by more than 5x on backoff and over 12x on circuit-breaker transitions. In multi-threaded Python, releasing the GIL (`py.allow_threads`) around nanosecond Rust calls lowers throughput by up to 14.4x relative to holding the GIL. Finally, end-to-end fast-fail speedups obey Amdahl's Law: pre-bound Rust breakers improve throughput by 2.1x–4.2x, whereas keeping URL parsing and map lookups in the host language collapses speedup to parity (1.01x in TypeScript; 0.97x in Python).

---

## 1. Introduction

HTTP clients in distributed applications rely on retry backoff with jitter, status and `Retry-After` classification, and domain-partitioned circuit breakers to avoid retry storms and cascading failures. Teams supporting SDKs in both TypeScript and Python must choose between maintaining separate pure-language implementations or consolidating resilience logic into a shared Rust library exposed via `Node-API` and `PyO3`.

Unlike numerical kernels or batch process-mining workloads (`Rust4PM`), client resilience checks execute in nanoseconds per outgoing request. They sit around network I/O, mutate shared per-domain state (`CLOSED` $\leftrightarrow$ `OPEN` $\leftrightarrow$ `HALF_OPEN`), and run after host-language URL parsing and hash-map lookups. Findings from coarse-grained FFI extensions therefore do not transfer directly to API clients.

We investigate when a shared Rust resilience engine improves the performance and behavioral consistency of TypeScript and Python clients compared with pure native implementations. We organize our study around four research questions:

- **RQ1 (Behavioral Equivalence):** Can cross-language differential testing expose latent semantic bugs across native and FFI-bound implementations and verify 100% normative parity?
- **RQ2 (Microbenchmark & FFI Floor):** What is the fixed dispatch cost of `Node-API` and `PyO3` relative to V8 TurboFan and CPython 3.14, and which operations cross the break-even point?
- **RQ3 (Python GIL Concurrency):** Across 1–8 Python threads, when does releasing the GIL (`py.allow_threads`) improve throughput versus introducing synchronization overhead?
- **RQ4 (End-to-End Regimes & Boundary Granularity):** How do microbenchmark differences translate to an HTTP client under normal (`200 OK`), retry (`503`/`429`), and fast-fail (`OPEN` circuit) workloads, and how does FFI boundary placement govern speedup under Amdahl's Law?

### Scope Boundaries
We exclude generic compute benchmarks unrelated to resilience, and we do not re-evaluate whether retries or circuit breakers improve downstream service availability. We also exclude host-only SDK features added after the benchmark freeze, specifically SmoothAPI `v1.6.0` multi-environment API key rotation (`ApiKeyPool` and automatic quota failover). That feature was implemented solely in the TypeScript and Python SDKs after `diff-003` and `perf-001`–`perf-003b` were recorded, with no shared Rust core path.

### Contributions
We contribute: (i) a reproducible five-way differential and performance evaluation harness with archived raw artifacts; (ii) paired statistical measurements of `Node-API` and `PyO3` dispatch floors against V8 and CPython; (iii) an analysis of GIL-release contention on nanosecond Rust calls across 1–8 threads; and (iv) a controlled isolation study (`perf-003` vs. `perf-003b`) demonstrating Amdahl's Law at the host/FFI boundary.

---

## 2. Background and Related Work

**Shared Rust Cores.** Küsters and van der Aalst (2024) introduced `Rust4PM` to expose process-mining algorithms from one Rust library to Java and Python ecosystems, demonstrating reduced duplication for batch log analytics. Schofield and Hodson (2023) benchmarked Rust-backed Python extensions for data structures, though later reviews flagged reproducibility gaps due to omitted source code. Both studies target bulk in-memory data processing rather than nanosecond-scale stateful client middleware across both Node.js and Python.

**FFI Toolchain Overhead.** Basso do Amaral et al. (2025) compared `PyO3`, `cffi`, and `ctypes` for Python-to-native calls, highlighting safety, boilerplate reduction, and call amortization via chunking. However, their evaluation focused on generic Python call patterns without a matched `Node-API` (`napi-rs`) baseline, stateful `Mutex`-protected transitions, or multi-threaded GIL-release contention.

**Resilience Benchmarking.** Retry backoff with jitter (Brooker, 2015), circuit breakers (Nygard, 2018), and RFC 9110 `Retry-After` headers (Fielding et al., 2022) underpin resilient HTTP clients. Aderaldo et al. (2024) built `ResilienceBench` to study how retry and circuit-breaker configurations affect microservice tail latency and failure amplification. Whereas `ResilienceBench` varies resilience parameters under one implementation, SmoothAPI holds the resilience specification fixed across five runtime paths to isolate the architectural cost of native-language code versus a shared Rust core.

---

## 3. System Architecture and Implementation Matrix

SmoothAPI evaluates five matched implementations of the same specification:
1. `rust_direct`: Direct Rust execution (`core/rust`), serving as the native-code reference floor.
2. `ts_native`: Pure TypeScript running on Node.js V8 TurboFan JIT (`packages/smooth-api-ts`).
3. `ts_napi`: TypeScript calling `core/rust` through `Node-API` (`bindings/node`).
4. `py_native`: Pure Python running on CPython 3.14 bytecode (`packages/smooth-api-py`).
5. `py_pyo3`: Python calling `core/rust` through `PyO3` (`bindings/python`, `smoothapi_rs`).

Three core resilience operations are evaluated:
- **Backoff Calculation:** Capped exponential progression $\min(d_{\max}, d_{\text{base}} \cdot 2^{\text{attempt}})$ across four jitter modes (`none`, `full`, `equal`, `decorrelated`) driven by a deterministic seeded PRNG.
- **Retry Policy Evaluation:** HTTP status classification (`2xx`, non-retryable `4xx`, `429`, `5xx`), `max_retries` bounds, and RFC 9110 `Retry-After` parsing.
- **Circuit Breaker State Machine:** Three-state transitions (`CLOSED` $\leftrightarrow$ `OPEN` $\leftrightarrow$ `HALF_OPEN`) with failure thresholds, cooldown windows, single-probe admission in `HALF_OPEN`, lease expiry, and `release_probe()` recovery.

---

## 4. Experimental Methodology

**Hardware and Software Environment.** All experiments ran on a Windows 11 (`10.0.26300-SP0`) workstation equipped with an **AMD Ryzen 7 7435HS** processor (8 physical cores, 16 logical threads) and **23.69 GiB** (24 GB) of RAM. Toolchain and binding versions were `rustc 1.93.1` (`--release`), `smooth-api-core v0.1.0`, `napi v2` (`napi4` feature), `PyO3 v0.23` (`extension-module`, `abi3-py310`), `Node.js v22.20.0`, and `CPython 3.14.0`.

**Measurement Controls.** Following JIT benchmarking methodology (Georges et al., 2007), the harness applies three runtime controls:
1. **Calibrated Sample Windows:** Iteration counts are scaled per language (`200M` in Rust down to `2.5M` in native Python) so each timed round spans hundreds of milliseconds.
2. **Compiler and JIT Guards:** Timed loops follow `50,000` warmup iterations, and JS/Python outputs feed live sinks. In Rust (`perf-001b`), both inputs and `&mut cb` are wrapped in `std::hint::black_box` on every call to prevent LLVM from constant-propagating state transitions across unrolled steps.
3. **Counterbalanced Rotation:** Over $n=5$ rounds, implementation execution order shifts cyclically by `(r - 1) mod N` to distribute thermal drift and background OS scheduling variation evenly.

**Statistical Procedures.** Every performance experiment executes $n=5$ counterbalanced rounds, and **no outliers are discarded**. Because summary JSON files store normal-approximation intervals ($1.96 s/\sqrt{n}$), we recompute all confidence intervals uniformly from raw per-round observations (`raw.csv`) using the two-sided Student $t$-distribution with $df = n - 1 = 4$ ($t_{0.975,4} = 2.7764$, $\text{CI}_{95\%} = \bar{x} \pm t_{0.975,4} \cdot s / \sqrt{5}$, where $s$ is sample standard deviation). Tables report both the 5-round **median** and **mean $\pm$ 95% CI**. Native-versus-FFI comparisons are evaluated using **paired round-by-round speedup ratios** and **paired differences** computed within each round $r \in \{1..5\}$; an observed effect is treated as indistinguishable from parity whenever its paired 95% CI spans `1.0x` (ratio) or `0` (difference).

---

## 5. Empirical Results

### 5.1 RQ1: Cross-Language Differential Verification (`diff-001` $\to$ `diff-003`)

We executed `run_differential.py` across all five implementations against canonical test vectors (`differential_vectors.json`). In the audited suite (`diff-003-audited`), the 120 test vectors consist of **115 normative vectors** (16 backoff, 12 seeded jitter across 4 modes, 26 retry policy, and 61 circuit-breaker steps) plus **5 host numeric-boundary vectors** (`NB01`–`NB05`) probing integer representation limits above IEEE-754 `Number.MAX_SAFE_INTEGER` ($2^{53}-1$), `i64::MAX`, and `u64::MAX`. Executed across 5 implementations, the 115 normative vectors yield **575 normative checks**, while the 5 boundary vectors record 25 implementation-specific boundary observations (summarized as 10 cross-runtime boundary checks). Table 1 tracks progress from baseline to audited parity.

| Run ID | Normative Checks | Passed | Failed |
| :--- | :---: | :---: | :---: |
| **`diff-001-baseline`** | 415 (83 vectors $\times$ 5) | 393 | **22** |
| **`diff-002-normalized`** | 405 (+10 boundary checks) | 405 | **0** |
| **`diff-003-audited`** | **575** (+10 boundary checks) | **575** | **0** |

Reconciling the archived `diff-001-baseline` report reveals 22 normative failures across three concrete bug classes plus 2 cross-language semantic ambiguities:
1. **Exponent Overflow and 64-Bit Precision Boundaries (14/22 mismatches):** Three float exponent overflows (`B10`, `B12`: `OverflowError` in `py_native`, `NaN` from $0 \times \infty$ in `ts_native`) and 11 large-integer precision/overflow divergences above $2^{53}-1$, `i64::MAX`, and `u64::MAX` (`B16`, `B17`, `B18`, `B20`).
2. **Non-RFC `Retry-After` Parsing Leniency (5/22 mismatches):** In `R20`–`R22`, `ts_native` and `py_native` accepted malformed `Retry-After` strings violating RFC 9110 `1*DIGIT` (fractional `"5.5"`, trailing characters `"5abc"`, and scientific notation `"1e3"`).
3. **Missing `HALF_OPEN` Single-Probe Lock in Rust (3/22 mismatches):** On `CB04` step 2, `rust_direct`, `ts_napi`, and `py_pyo3` admitted a second concurrent probe (`can_request = true`) while already in `HALF_OPEN`.
4. **Two Semantic Ambiguities (`R04` and `CB09`):** Unmodified packages disagreed on `304 Not Modified` classification (`Terminal` in Rust vs. `Success` in native TS/Python) and whether reading state after cooldown expiry lazily reports `HALF_OPEN` or remains `OPEN`.

Normalization (`diff-002`) and auditing (`diff-003`) resolved these divergences, corrected RFC 9110 `Retry-After: "0"` handling (`0 ms` valid), verified cooldown boundaries (`t - 1`, `t`, `t + 1`), added `release_probe()` with lease expiry, and validated all 4 jitter modes (**575/575** normative checks passed).

---

### 5.2 RQ2: Microbenchmarks and FFI Boundary Floor (`perf-001` & `perf-001b`)

Table 2 reports the 5-round medians, means $\pm$ 95% Student-$t$ CIs, and paired round-by-round speedup ratios for all core workloads (`perf-001` and `perf-001b`). Table 3 isolates raw FFI dispatch via `noop_native(i64) -> i64`.

| Operation | `rust_direct` | `ts_native` | `ts_napi` | `py_native` | `py_pyo3` | Paired TS Ratio | Paired Py Ratio |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`backoff_deterministic`** | **3.21 ns** (3.47 $\pm$ 0.67) | 45.38 ns (58.04 $\pm$ 35.67) | 113.28 ns (134.22 $\pm$ 51.05) | 552.94 ns (792.37 $\pm$ 670.51) | **95.07 ns** (109.77 $\pm$ 38.70) | **0.41x** (0.45 $\pm$ 0.28x) | **5.54x** (7.69 $\pm$ 7.07x) |
| **`retry_policy_evaluation`** | **7.17 ns** (7.43 $\pm$ 0.82) | 24.26 ns (25.06 $\pm$ 3.20) | 802.70 ns (792.90 $\pm$ 27.74) | 429.85 ns (450.12 $\pm$ 60.24) | **424.83 ns** (392.02 $\pm$ 88.94) | **0.03x** (0.03 $\pm$ 0.00x) | **1.02x** (1.20 $\pm$ 0.45x) |
| **`circuit_breaker_transitions`** | **2.03 ns\*** (2.04 $\pm$ 0.03) | 28.36 ns (29.42 $\pm$ 3.24) | 193.26 ns (194.27 $\pm$ 6.86) | 1350.38 ns (1369.72 $\pm$ 62.68) | **105.63 ns** (104.70 $\pm$ 6.75) | **0.15x** (0.15 $\pm$ 0.02x) | **13.53x** (13.11 $\pm$ 0.99x) |

*\*Note (`perf-001b`):* `perf-001b` measured `rust_direct` with per-call `black_box(&mut cb)`; unguarded `perf-001` measured `0.38 ns` due to LLVM constant propagation.

| FFI Boundary Probe | Median (ns) | Mean $\pm$ 95% CI (ns) |
| :--- | :---: | :---: |
| `rust_direct` `noop` | 1.13 | 1.16 $\pm$ 0.11 |
| `ts_native` `noop` | 0.90 | 0.94 $\pm$ 0.12 |
| **Node-API `noop_native`** | **32.46** | 32.52 $\pm$ 0.96 |
| `py_native` `noop` | 46.12 | 59.96 $\pm$ 40.07 |
| **PyO3 `noop_native` (GIL held)** | **56.30** | 74.03 $\pm$ 51.33 |
| PyO3 `noop_nogil` (GIL released) | 102.54 | 101.84 $\pm$ 4.54 |

![Microbenchmark Latency Across Five Implementations](../figures/exp-002-latency.png)
![Microbenchmark Throughput Across Five Implementations](../figures/exp-002-throughput.png)
![Relative Speedup of Rust-Backed Bindings Over Native Host Implementations](../figures/exp-002-speedup.png)

**V8 vs. CPython Break-Even:** On Node.js, V8 TurboFan compiles retry evaluation (`24.26 ns` median) and circuit-breaker transitions (`28.36 ns` median) below the `32.46 ns` Node-API dispatch floor. Every single-call `ts_napi` path is therefore slower than native TypeScript (paired ratios `0.03x–0.41x`), with optional `Retry-After` string marshaling pushing `retry_policy_evaluation` to `802.70 ns`. On CPython, bytecode execution costs `430–1,350 ns`, so PyO3 achieves a **13.53x** paired median speedup (`13.11 ± 0.99x`) on circuit-breaker transitions and **5.54x** median speedup on backoff (though early-round JIT/cache variance widened the backoff CI to `7.69 ± 7.07x`), while string-heavy retry evaluation remains at parity (paired CI `1.20 ± 0.45x`).

---

### 5.3 RQ3: Python GIL Concurrency and Scaling (`perf-002`)

Experiment `perf-002` evaluated 1, 2, 4, and 8 OS threads synchronized with `threading.Barrier` across stateless backoff, per-thread breakers, and a shared `Mutex` breaker (Table 4, Figure 4). All numbers come directly from the authoritative Barrier-synchronized dataset in `perf-002-gil-concurrency/raw.csv` plotted in `exp-003-concurrency.png`, superseding an earlier unsynchronized draft summary.

| Workload | Threads | `py_native` (ops/s) | GIL Held (ops/s) | GIL Released (ops/s) | Paired Held / Rel. | Paired Held / Native |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`backoff_concurrent`** | 1 | 0.85M (1.06 $\pm$ 0.47M) | **4.81M** (6.04 $\pm$ 2.43M) | 2.82M (3.83 $\pm$ 2.13M) | 1.63x (1.65 $\pm$ 0.28x) | 5.68x (5.71 $\pm$ 0.51x) |
| | 2 | 1.48M (1.28 $\pm$ 0.37M) | **6.18M** (5.90 $\pm$ 2.08M) | 2.97M (2.99 $\pm$ 0.70M) | 1.81x (1.95 $\pm$ 0.37x) | 4.64x (4.56 $\pm$ 0.58x) |
| | 4 | 1.74M (1.65 $\pm$ 0.17M) | **8.58M** (8.56 $\pm$ 0.53M) | 2.17M (2.18 $\pm$ 0.11M) | 3.97x (3.92 $\pm$ 0.15x) | 5.18x (5.19 $\pm$ 0.46x) |
| | 8 | 1.78M (1.77 $\pm$ 0.08M) | **8.97M** (8.96 $\pm$ 0.37M) | 0.97M (0.97 $\pm$ 0.04M) | **8.96x** (9.24 $\pm$ 0.69x) | **5.06x** (5.07 $\pm$ 0.28x) |
| **`circuit_independent`** | 1 | 1.13M (1.12 $\pm$ 0.07M) | **9.51M** (9.07 $\pm$ 1.43M) | 4.74M (4.83 $\pm$ 0.60M) | 2.01x (1.90 $\pm$ 0.41x) | 8.33x (8.07 $\pm$ 0.89x) |
| | 2 | 1.18M (1.16 $\pm$ 0.04M) | **9.84M** (9.56 $\pm$ 0.77M) | 3.07M (3.01 $\pm$ 0.26M) | 3.16x (3.20 $\pm$ 0.44x) | 8.39x (8.24 $\pm$ 0.83x) |
| | 4 | 1.21M (1.21 $\pm$ 0.03M) | **10.27M** (9.74 $\pm$ 1.35M) | 1.66M (1.66 $\pm$ 0.05M) | 6.20x (5.89 $\pm$ 0.94x) | 8.32x (8.06 $\pm$ 1.13x) |
| | 8 | 1.20M (1.20 $\pm$ 0.01M) | **9.84M** (9.78 $\pm$ 0.39M) | 0.68M (0.68 $\pm$ 0.01M) | **14.44x** (14.42 $\pm$ 0.33x) | **8.13x** (8.12 $\pm$ 0.31x) |
| **`circuit_shared`** | 1 | 1.21M (1.22 $\pm$ 0.04M) | **9.85M** (9.23 $\pm$ 2.45M) | 5.30M (5.36 $\pm$ 0.23M) | 1.86x (1.72 $\pm$ 0.42x) | 8.14x (7.57 $\pm$ 1.95x) |
| | 2 | 1.22M (1.20 $\pm$ 0.04M) | **10.08M** (9.92 $\pm$ 0.78M) | 3.18M (3.19 $\pm$ 0.10M) | 3.17x (3.11 $\pm$ 0.22x) | 8.22x (8.24 $\pm$ 0.59x) |
| | 4 | 1.18M (1.19 $\pm$ 0.03M) | **9.97M** (9.78 $\pm$ 0.75M) | 1.68M (1.68 $\pm$ 0.05M) | 5.94x (5.83 $\pm$ 0.50x) | 8.32x (8.22 $\pm$ 0.54x) |
| | 8 | 1.17M (1.18 $\pm$ 0.03M) | **9.53M** (9.63 $\pm$ 0.78M) | 0.71M (0.71 $\pm$ 0.01M) | **13.22x** (13.58 $\pm$ 1.04x) | **8.23x** (8.18 $\pm$ 0.58x) |

![Python GIL Concurrency Scaling Across 1 to 8 Threads](../figures/exp-003-concurrency.png)

Holding the GIL outperforms `py.allow_threads` across every workload and thread count, reaching paired median speedups of **8.96x** (`backoff_concurrent`), **14.44x** (`circuit_independent`), and **13.22x** (`circuit_shared`) at 8 threads, while beating `py_native` by **5.06x–8.23x**. Releasing and reacquiring the GIL every `~100 ns` adds `+46.24 ns` even without contention (Table 3) and forces threads into OS mutex and condition-variable contention as thread count rises. A plausible explanation for the sustained `8.97M–10.27M ops/sec` throughput when holding the GIL is that CPython schedules thread yields using its `5 ms` `sys.getswitchinterval()` timer rather than on every C-extension call, amortizing GIL transitions across long runs of native calls while naturally serializing access to shared Rust state (we did not directly instrument internal interpreter switch events).

---

### 5.4 RQ4: End-to-End API Client Regimes and Boundary Granularity (`perf-003` vs. `perf-003b`)

Experiment `perf-003` benchmarked complete HTTP clients against a local keep-alive Node.js server (`127.0.0.1:3099`) across three scenarios (Table 5).

| Scenario | Impl. | Throughput (req/s: Med., Mean $\pm$ 95% CI) | P50 (ms) | P95 (ms) | P99 (ms) | CPU/1k (ms) | Paired Speedup |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`normal_200`** | `ts_native` | 1,743.1 (1,650.6 $\pm$ 630.3) | 0.60 | 1.18 | 2.12 | 875.5 | 1.00x |
| | `ts_napi` | 2,014.1 (1,771.9 $\pm$ 623.5) | 0.57 | 1.01 | 1.76 | 945.0 | 1.06x (1.08 $\pm$ 0.12x) |
| | `py_native` | 782.7 (886.3 $\pm$ 258.1) | 1.11 | 1.64 | 2.05 | 1,078.1 | 1.00x |
| | `py_pyo3` | 901.4 (893.7 $\pm$ 234.2) | 1.10 | 1.62 | 1.93 | 1,031.3 | 0.92x (1.03 $\pm$ 0.25x) |
| **`intermittent_503_429`** | `ts_native` | 68.2 (68.1 $\pm$ 1.2) | 15.44 | 16.30 | 16.71 | 2,173.6 | 1.00x |
| | `ts_napi` | 67.3 (67.2 $\pm$ 1.1) | 15.43 | 16.27 | 16.64 | 2,048.8 | 0.99x (0.99 $\pm$ 0.03x) |
| | `py_native` | 318.3 (311.5 $\pm$ 46.8) | 3.30 | 4.63 | 5.14 | 2,225.0 | 1.00x |
| | `py_pyo3` | 333.8 (344.5 $\pm$ 35.1) | 2.98 | 4.19 | 4.87 | 1,962.5 | 1.04x (1.12 $\pm$ 0.17x) |
| **`repeated_failures_cb`** | `ts_native` | 281,621 (293,000 $\pm$ 45,831) | 0.0020 | 0.0046 | 0.0083 | 7.84 | 1.00x |
| | `ts_napi` | **595,366** (615,820 $\pm$ 131,457) | **0.0007** | **0.0014** | **0.0027** | **3.76** | **2.13x** (2.10 $\pm$ 0.30x) |
| | `py_native` | 192,755 (193,714 $\pm$ 10,763) | 0.0039 | 0.0078 | 0.0090 | 5.00 | 1.00x |
| | `py_pyo3` | **798,709** (816,411 $\pm$ 123,534) | **0.0006** | **0.0010** | **0.0013** | **1.56** | **4.29x** (4.22 $\pm$ 0.62x) |

![End-to-End Throughput Across Three Operational Regimes](../figures/exp-004-throughput.png)
![End-to-End Tail Latency Percentiles](../figures/exp-004-latency.png)
![End-to-End CPU and Memory Consumption](../figures/exp-004-cpu-memory.png)
![Microbenchmark vs. End-to-End Relative Speedup](../figures/exp-004-speedup.png)

**Normal and Intermittent-Retry Regimes:** In `normal_200`, loopback TCP round-trips dominate client overhead, and the paired 95% CIs span parity (`1.08 ± 0.12x` for TS, `+121.4 ± 198.8 req/s`; `1.03 ± 0.25x` for Python, `+7.4 ± 176.4 req/s`). In `intermittent_503_429`, the local server (`e2e_server.mjs`) guarantees deterministic single-retry behavior using per-request query identifiers (`?id=<round>_<idx>`) tracked in an in-memory `seenIds` map: on the first attempt (`!seenIds.has(id)`), it stores `id` and replies with `503` (even indices, triggering a `1 ms` backoff wait) or `429` with `Retry-After: 0` (odd indices, `0 ms` wait); on the retry attempt with the same `id`, it deletes `id` and returns `200 OK`, preventing a retry from receiving a second failure. On Windows, Node.js `setTimeout` clamps `0 ms` waits to `1 ms` and runs against the `64 Hz` (`15.625 ms`) OS timer tick, whereas Python `time.sleep(0)` yields within the current tick. Cross-language throughput between Node.js (`~68 req/s`) and Python (`311–345 req/s`) therefore reflects host timer scheduling rather than resilience overhead; only within-language paired comparisons (`0.99 ± 0.03x` for TS; `1.12 ± 0.17x` for Python) measure the resilience engine, and both span parity.

#### Fair Fast-Fail Isolation (`perf-003b-fair-fast-fail`)
In `perf-003`, native clients parsed URLs (`new URL()` / `urlparse()`), resolved partition keys, and queried a domain `Map`/`dict` on every request, while FFI wrappers held a pre-bound `NativeCircuitBreaker`. Experiment `perf-003b` ran both paths with identical pre-breaker host work so only the circuit-breaker implementation differed (Table 6).

| Impl. | `perf-003` Med. (req/s) | `perf-003b` Med. / Mean $\pm$ 95% CI | P50 (µs) | CPU/1k (ms) | `perf-003` Paired Spd. | `perf-003b` Paired Spd. |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`ts_native`** | 281,621 | 261,916 (265,618 $\pm$ 40,806) | 2.2 | 11.86 | 1.00x | 1.00x |
| **`ts_napi`** | 595,366 | 269,970 (268,694 $\pm$ 23,279) | 2.3 | **8.14** | **2.13x** (2.10 $\pm$ 0.30x) | **0.96x** (1.03 $\pm$ 0.21x; -31% CPU) |
| **`py_native`** | 192,755 | 204,295 (200,889 $\pm$ 7,832) | 3.9 | 5.31 | 1.00x | 1.00x |
| **`py_pyo3`** | 798,709 | 198,090 (194,038 $\pm$ 16,384) | 3.9 | **4.38** | **4.29x** (4.22 $\pm$ 0.62x) | **0.96x** (0.97 $\pm$ 0.09x; -18% CPU) |

![Controlled Fair Fast-Fail Comparison (perf-003 vs perf-003b)](../figures/exp-004b-fair-fast-fail.png)

By Amdahl's Law (Amdahl, 1967), when host pre-work $T_{\text{host}}$ (`~2.0 µs` in V8; `~3.8 µs` in Python) precedes circuit-breaker check $T_{\text{cb}}$, fast-fail speedup is bounded by:

$$S_{\text{e2e}} = \frac{T_{\text{host}} + T_{\text{cb,native}}}{T_{\text{host}} + T_{\text{cb,ffi}}}$$

Because $T_{\text{host}} \gg T_{\text{cb,native}}$, swapping only the leaf circuit breaker yields $S_{\text{e2e}} \approx 1.0$ (paired 95% CIs `1.03 ± 0.21x` for TS and `0.97 ± 0.09x` for Python), though CPU time per 1,000 requests drops by 31% in TS and 18% in Python. Reaching the `2.13x–4.29x` fast-fail speedup from `perf-003` requires either pre-binding endpoint breakers or moving URL parsing and domain routing across the FFI boundary.

---

## 6. Exploratory Engineering Data: Artifact Footprint and Module Load Overhead

As exploratory engineering context outside our four core RQs, Table 7 reports artifact sizes and cold-start module load times across 15 fresh subprocess invocations (2 warmup runs, Student-$t$ 95% CIs with $df=14$). To ensure apples-to-apples comparisons, we group measurements by equivalent entrypoint scope and omit uncompiled Rust source size (`21.85 KiB` across 4 files in `core/rust/src`) from compiled artifact rows.

| Scope / Entrypoint | Size | Load: Med. (Mean $\pm$ 95% CI) |
| :--- | :---: | :---: |
| **Core JS vs. Node-API Extension (No HTTP Adapters)** | | |
| Native TS (`dist/*.js`) | 39.97 KiB | 9.44 ms (9.62 $\pm$ 0.30 ms) |
| Node-API (`.node` DLL) | 262.00 KiB | **4.66 ms** (4.61 $\pm$ 0.17 ms) |
| **Core Python Resilience vs. Standalone PyO3** | | |
| Py Core (`config+utils+state`) | 20.51 KiB | 101.95 ms (102.02 $\pm$ 1.76 ms) |
| Standalone PyO3 (`smoothapi_rs`) | 291.63 KiB | **2.10 ms** (2.21 $\pm$ 0.20 ms) |
| **Complete Public Python SDK (Eager HTTP Transports)** | | |
| Native SDK (`import smooth_api`) | 65.65 KiB | 615.40 ms (619.96 $\pm$ 9.59 ms) |
| SDK + PyO3 (`smooth_api + rs`) | 357.28 KiB | 626.18 ms (633.91 $\pm$ 12.40 ms) |

Compiled Rust extensions remain under `300 KiB` and load standalone in `2.1–4.7 ms`. In Python, the `~620 ms` cold-start of the public `smooth_api` entrypoint is dominated by eagerly importing third-party HTTP libraries (`requests`, `httpx`, and `aiohttp`); adding `smoothapi_rs.pyd` on top of the full SDK increases import time by only `~11–14 ms`. The primary engineering cost is cross-platform CI packaging (`cibuildwheel` and multi-target `.node` prebuilds) rather than startup overhead.

---

## 7. Threats to Validity

- **Internal Validity:** In `perf-003`, Windows' 64 Hz (`15.625 ms`) timer tick and Node.js clamping `setTimeout(fn, 0)` to `1 ms` capped `intermittent_503_429` throughput at `~68 req/s` for both `ts_native` and `ts_napi`. Cross-language comparisons in this regime are confounded by runtime timer semantics, restricting valid attribution to within-language paired comparisons. Similarly, in `perf-002`, the `sys.getswitchinterval()` mechanism is inferred from CPython scheduling design rather than directly instrumented via GIL-switch tracing.
- **External Validity:** All benchmarks ran on a single Windows 11 AMD64 workstation (AMD Ryzen 7 7435HS, 23.69 GiB RAM) against a local loopback server. Linux or macOS schedulers and higher WAN RTTs (`20–200 ms`) would alter timer-bound retry rates and further dilute client CPU differences in healthy traffic while leaving in-process fast-fail behavior unchanged.
- **Construct Validity:** End-to-end runs issued sequential HTTP requests per round to isolate per-request latency and CPU without connection-pool queueing; concurrent in-flight HTTP traffic, Node.js event-loop delay under parallel load, batched FFI array calls, and post-freeze host-only features (`v1.6.0` `ApiKeyPool`) remain outside this study.

---

## 8. Conclusion

**Measured Findings.** Across five matched implementations of SmoothAPI, differential testing exposed 22 baseline mismatches and 2 semantic ambiguities before establishing 575/575 normative parity. In microbenchmarks, `Node-API` (`32.46 ns` floor) is slower than V8 TurboFan (`0.03x–0.41x`), whereas `PyO3` (`56.30 ns` GIL-held floor) beats CPython 3.14 by **5.54x** (backoff) and **13.53x** (circuit breaker). In multi-threaded Python, holding the GIL outperforms `py.allow_threads` by **1.63x–14.44x** across 1–8 threads. End-to-end, pre-bound Rust breakers improve fast-fail throughput by **2.13x** (TS) and **4.29x** (Python), but equal-path isolation (`perf-003b`) reduces throughput speedups to parity (`0.96x` median; 95% CIs spanning `1.0x`) whenever URL parsing and map lookups remain in the host language.

**Proposed Architectural Recommendations.** Based on these measurements, we recommend that polyglot SDK teams: (1) adopt a shared Rust core primarily for differential behavioral parity across languages and runtime acceleration in Python rather than single-call speedups in V8; (2) draw coarse-grained FFI boundaries that either pre-bind endpoint circuit breakers or move URL parsing and domain-map routing into Rust; (3) keep the GIL held for nanosecond-scale PyO3 calls; and (4) guard mutable Rust state with per-call `std::hint::black_box` during microbenchmarking.

---

## References

- Aderaldo, C. M., Mendonça, N. C., Costa, T. M., Vasconcelos, D. M., Cámara, J., & Garlan, D. (2024). *ResilienceBench: A Benchmark Framework for Microservice Resilience Patterns.*
- Amdahl, G. M. (1967). *Validity of the Single Processor Approach to Achieving Large Scale Computing Capabilities.* Proc. AFIPS Spring Joint Computer Conference, 30, 483–485.
- Beazley, D. (2010). *Understanding the Python GIL.* PyCon US.
- Brooker, M. (2015). *Exponential Backoff and Jitter.* AWS Architecture Blog.
- do Amaral, I. B., et al. (2025). *Rust vs. C for Python Libraries: Evaluating Rust-Compatible Bindings Toolchains.* arXiv:2507.00264.
- Fielding, R. T., Nottingham, M., & Reschke, J. (2022). *HTTP Semantics (RFC 9110).* IETF.
- Georges, A., Buytaert, D., & Eeckhout, L. (2007). *Statistically Rigorous Java Performance Evaluation.* Proc. ACM SIGPLAN OOPSLA, 57–76.
- Küsters, A., & van der Aalst, W. M. P. (2024). *Developing a High-Performance Process Mining Library with Java and Python Bindings in Rust.* arXiv:2401.14149.
- NAPI-RS Contributors. (2025). *NAPI-RS: A Framework for Building Compiled Node.js Addons in Rust via Node-API.* https://napi.rs
- Nygard, M. T. (2018). *Release It! Design and Deploy Production-Ready Software* (2nd ed.). Pragmatic Bookshelf.
- PyO3 Project Contributors. (2025). *PyO3: Rust Bindings for the Python Interpreter.* https://pyo3.rs
- Schofield, E. J., & Hodson, D. D. (2023). *Benchmark Performance of a Rust-Based Python Extension.* Proc. CSCE.
