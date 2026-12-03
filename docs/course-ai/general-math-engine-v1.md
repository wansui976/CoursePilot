# Course AI General Math Engine v1

**Status:** P1 implementation in progress. This document defines the reusable math subsystem; it is not a claim that every listed domain is already available in the application.

## Design decision

Course AI uses a backend-neutral, versioned Math IR and a replaceable computer-algebra backend. It must not grow as a collection of one-off formula handlers or rely on an LLM to certify its own answers.

The first backend is Symplex, pinned to version 0.60.1. Symplex is a pure-Rust computer algebra system distributed under MIT OR Apache-2.0 and requires Rust 1.93 or newer. Its API is pre-1.0, so the exact version is pinned behind Course AI adapters. Upgrades require golden-test review and cross-platform CI.

Upstream:
- https://github.com/cgorski/symplex
- https://docs.rs/symplex/0.60.1/symplex/
- https://crates.io/crates/symplex/0.60.1

## Architecture

1. **Input adapters** — text, OCR, LaTeX conversion and course material extraction produce structured Math IR. Recognition confidence and original source are retained outside the symbolic expression.
2. **Math IR** — typed JSON AST, explicit target type, goal, variable assumptions and schema version. The IR does not expose Symplex types, so a future backend can be added without changing stored problems or frontend contracts.
3. **Engine facade** — validates the IR, applies resource limits, selects an operation and creates a fresh symbolic context for each request.
4. **Backend adapters** — Symplex currently provides scalar symbolic/numeric operations. Future adapters can add linear algebra, statistics, units and engineering-specific operations.
5. **Verification report** — returns result, method, assumptions, limitations and a four-state status. An LLM explanation is downstream of this report; it cannot upgrade the status.
6. **Course AI integration** — Tauri commands expose execution and capability discovery. The assistant tool and visible step-by-step solution integration are follow-on tasks; the math command is not yet the default quiz-solving path.

## Math IR v1

MathProblem contains:
- schema_version (currently 1) and an optional problem id;
- a target: scalar expression, equation, matrix, vector or data set;
- a goal: simplify, expand, factor, differentiate, integrate, definite/numerical integration, limit, solve, evaluate, substitute-and-evaluate or prove equivalence;
- declared variables and assumptions;
- optional provenance such as OCR, converted LaTeX or model-structured input.

Scalar expressions are represented as a typed AST: integer, rational, decimal, symbol, constant, negate, addition, multiplication, power or named mathematical function. A restricted source-expression leaf is also available for text/OCR/assistant ingress; it accepts only a bounded ASCII math grammar and is parsed by the backend. Arbitrary code, attribute access and command execution are not part of the grammar.

The matrix target now has an exact-arithmetic adapter for determinant, inverse, rank, trace, transpose, addition, subtraction, multiplication and linear-system solving. Vector and data-set targets remain reserved and return unverified until matching adapters exist; they are never silently coerced into scalar expressions.

## Exposed operations in this increment

- Exact symbolic simplification, expansion and polynomial factorization.
- Symbolic differentiation, including higher derivatives.
- Indefinite integration with derivative reverse-check.
- Exact definite integration where the backend can establish a closed form.
- Numerical definite integration, explicitly marked approximate.
- Two-sided and one-sided limits.
- Scalar/equality equation solving with exact substitution checks on returned candidates.
- Arbitrary-precision decimal evaluation and exact substitution before evaluation.
- Three-valued symbolic equality: equivalent, not equivalent or unknown.
- Matrix determinant, inverse, rank, trace, transpose, addition, subtraction, multiplication and linear-system solving, with substitution checking for returned linear-system solutions.

The Symplex backend itself contains more functionality than this adapter exposes. Do not infer that a domain is available in Course AI just because the upstream library has a related API.

## Verification status contract

- **verified** — the specific symbolic claim was decided by the backend's exact equality query. This is not a proof-assistant certificate.
- **partially_verified** — a symbolic or numeric result was produced, but independent completeness/domain verification is not established.
- **unverified** — unsupported target, unresolved symbolic form, solver refusal or computation error. This does not mean the mathematical problem has no solution.
- **rejected** — malformed or out-of-policy Math IR.

A numeric approximation must never be presented as an exact symbolic proof. A finite candidate list must not be presented as a proof of completeness. An unknown equality result must not be treated as false.

## Resource and safety limits

Current IR-level limits:
- 512 expression nodes and 64 nesting levels;
- 4096 serialized expression-source bytes;
- 32 declared variables;
- derivative order 1 through 16;
- decimal precision 1 through 100 digits;
- matrices up to 32 by 32 in the IR schema and matrix backend.

The Tauri command runs computation on a blocking worker so the UI thread is not used for symbolic work. These limits are not a hard CPU or memory sandbox. Before exposing arbitrary remote or multi-user math requests, add process isolation, concurrency quotas and enforceable wall-clock/memory budgets. Do not assume an async timeout can terminate a running native thread.

## Capability roadmap

### P1 — General scalar engine
- [x] Versioned Math IR and validation.
- [x] Symplex adapter and Tauri execution/capability commands.
- [x] Algebra, calculus, limits, equation solving and numeric evaluation.
- [ ] Golden corpus covering exact, approximate, singular, domain-sensitive and unsupported cases.
- [ ] CI on Windows, Android and iOS for the final engine commit.

### P2 — General mathematics
- [x] Matrix construction and linear algebra: determinant, inverse, rank, trace, transpose, matrix arithmetic and linear systems.
- [ ] Vector operations and eigenvalue decomposition.
- [ ] Sets, intervals, inequalities and solution-domain reporting.
- [ ] Sequences, series, summation and products.
- [ ] Probability/statistics and distribution operations.
- [ ] Complex numbers and branch/domain conditions in result reports.

### P3 — Engineering and applied mathematics
- [ ] Units and dimensional analysis.
- [ ] ODE systems, Laplace/Fourier transforms and control-system calculations.
- [ ] Numerical methods, optimization and error estimates.
- [ ] Geometry, vectors/tensors and selected PDE workflows where a mature backend supports them.

### P4 — Course AI integration
- [x] Assistant math tool using Math IR source-expression nodes, with strict schema validation.
- [ ] AI-generated step plan followed by deterministic engine calls.
- [ ] Per-step verification and error localization.
- [ ] Frontend rendering of exact/approximate results, assumptions and warnings.
- [ ] Course-level knowledge mapping and explanations grounded in course material.

## Acceptance policy

A release is not accepted because a PR exists or a single platform builds. Acceptance requires:
1. Rust unit tests and a curated golden corpus;
2. exact-vs-numeric status tests and domain/singularity tests;
3. Windows, Android and iOS builds;
4. no silent conversion of unsupported operations into successful answers;
5. the assistant/UI to display the engine's status and limitations.
