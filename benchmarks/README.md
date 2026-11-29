# SmoothAPI Benchmark Suite

This directory contains standalone, reproducible benchmark harnesses for measuring the execution performance of the SmoothAPI resilience engine across Rust, TypeScript (Node.js), and Python.

## Structure

```text
benchmarks/
├── config/
│   ├── benchmark.json            # Shared workload parameters and test vectors
│   └── differential_vectors.json # Canonical 5-implementation parity test suite
├── rust/                         # Rust release & differential benchmark runner
├── typescript/                   # TypeScript / Node.js micro & E2E runners (bench.mjs, bench_e2e.mjs)
├── python/                       # Python micro & E2E runners (bench.py, bench_e2e.py)
├── tests/                        # Differential verification harnesses (Rust, Node, Python)
├── scripts/
│   ├── run_all.py                # Baseline exp-001 orchestrator with round rotation
│   ├── run_differential.py       # 5-way differential verification harness
│   ├── run_perf_001.py           # 5-way core operation microbenchmarks
│   ├── run_perf_001b.py          # Direct Rust black_box & raw FFI floor validation
│   ├── run_perf_002.py           # Python GIL concurrency & scaling benchmark
│   ├── run_perf_003.py           # End-to-end API client benchmark
│   ├── run_perf_003b.py          # Fair fast-fail isolation benchmark
│   ├── e2e_server.mjs            # Local keep-alive HTTP fault-injection server
│   └── plot_results.py           # Publication figure generator
├── research/                     # Research design, methodology, logs, findings & figures
└── results/                      # Immutable recorded experiment outputs
    └── README.md                 # Result format and experiment index
```

## Running Benchmarks

### 1. Run Cross-Language Differential Verification (`diff-003`)
```bash
python benchmarks/scripts/run_differential.py
```

### 2. Run a Short Pilot or Baseline (`exp-001`)
```bash
python benchmarks/scripts/run_all.py --pilot
python benchmarks/scripts/run_all.py --experiment-id exp-001
```

### 3. Run the FFI & End-to-End Performance Suite (`perf-001` – `perf-003b`)
```bash
python benchmarks/scripts/run_perf_001.py
python benchmarks/scripts/run_perf_001b.py
python benchmarks/scripts/run_perf_002.py
python benchmarks/scripts/run_perf_003.py
python benchmarks/scripts/run_perf_003b.py
```

### 4. Run Individual Language Runners
Each runner can be executed independently with custom iterations and warmups:

- **Rust:**
  ```bash
  cargo run --release --manifest-path benchmarks/rust/Cargo.toml -- --workload backoff_deterministic --iterations 1000000 --round 1
  ```
- **TypeScript:**
  ```bash
  node benchmarks/typescript/bench.mjs --workload backoff_deterministic --iterations 1000000 --round 1
  ```
- **Python:**
  ```bash
  python benchmarks/python/bench.py --workload backoff_deterministic --iterations 1000000 --round 1
  ```

## Measurement Integrity Controls
- **Correctness First:** Every runner executes strict behavioral assertions before entering timed loops. If any calculation differs from expected vectors, the process aborts.
- **DCE Prevention:** Uses `std::hint::black_box` in Rust and sink accumulation in TypeScript/Python.
- **Round Rotation:** The orchestrator shifts language order between rounds to counteract CPU thermals and scheduler skew.
- **Immutability:** Existing experiment directories cannot be overwritten.

---

## Completed Experiment Suite Summary

> **Scope Note (`v1.6.0`):** Multi-env API key rotation (`ApiKeyPool` / automatic quota failover), released in `v1.6.0` after the frozen benchmark suite, is implemented solely in the host TypeScript and Python SDKs without a shared Rust core/FFI path and is **out of scope** for this research suite.

| Experiment | Scope | Headline Result | Artifact |
|---|---|---|---|
| **Baseline (`exp-001`)** | Pure Rust vs TS vs Python backoff & retry | Rust `2.81 ns` / `5.76 ns` (`46.6x` / `51.1x` faster than Python) | [exp-001](./results/exp-001/summary.json) |
| **Differential (`diff-003`)** | 5-implementation behavioral parity | **575/575** normative checks passed (resolved 22 baseline bugs) | [diff-003](./results/diff-003-audited/report.json) |
| **Microbenchmarks (`perf-001`, `perf-001b`)** | Core ops + raw FFI floor | `ts_napi` slower than `ts_native` (`0.03x–0.40x`; `32.46 ns` FFI floor); `py_pyo3` up to `12.78x` faster than `py_native` | [perf-001](./results/perf-001-microbenchmarks/summary.json), [perf-001b](./results/perf-001b-validation/summary.json) |
| **GIL Scaling (`perf-002`)** | Python `1–8` threads (`GIL held` vs `allow_threads`) | Holding GIL beats `allow_threads` by `1.63x–14.44x` (median paired) and `py_native` by `5.06x–8.23x` at 8 threads | [perf-002](./results/perf-002-gil-concurrency/summary.json) |
| **End-to-End (`perf-003`)** | Local HTTP client across 3 regimes | `normal_200` I/O-bound (`1.07x` TS / `1.01x` Py); `intermittent_503_429` timer-bound (`0.99x` / `1.11x`); pre-bound `repeated_failures_cb` `2.10x` TS / `4.21x` Py | [perf-003](./results/perf-003-end-to-end/summary.json) |
| **Fair Fast-Fail (`perf-003b`)** | Matched pre-breaker URL parsing & `Map`/`dict` lookup | Throughput collapses to `1.01x` TS / `0.97x` Py (CPU `-31%` / `-18%`), proving Amdahl's Law at host/FFI boundary | [perf-003b](./results/perf-003b-fair-fast-fail/summary.json) |

### Research Documentation & Result Index
- [research/README.md](./research/README.md): Research questions, scope boundaries, and roadmap
- [research/methodology.md](./research/methodology.md): Experimental design, controls, and scenario definitions
- [research/experiment-log.md](./research/experiment-log.md): Chronological record of all experiment runs
- [research/findings.md](./research/findings.md): Full statistical tables, figures, and architectural synthesis
- [results/README.md](./results/README.md): Machine-readable artifact index

