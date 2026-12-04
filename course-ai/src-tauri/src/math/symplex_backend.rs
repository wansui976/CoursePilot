use super::ir::{
    MathAssumption, MathCapabilities, MathGoal, MathLimitDirection, MathProblem, MathRelation,
    MathResult, MathStatus, MathTarget, MATH_IR_SCHEMA_VERSION,
};
use crate::math::ir::MathExpr;
use symplex::prelude::{Assumption, Context, Direction, Equation, Ex, Matrix};

const ENGINE_NAME: &str = "symplex";
const ENGINE_VERSION: &str = "0.60.1";

pub fn capabilities() -> MathCapabilities {
    MathCapabilities {
        schema_version: MATH_IR_SCHEMA_VERSION,
        engine: ENGINE_NAME.into(),
        engine_version: ENGINE_VERSION.into(),
        expression_model: "CoursePilot Math IR v1 (typed AST plus restricted source-expression ingress)".into(),
        operations: vec![
            "simplify".into(), "expand".into(), "factor".into(),
            "differentiate".into(), "integrate".into(), "definite_integrate".into(),
            "numerical_definite_integrate".into(), "limit".into(), "solve".into(),
            "evaluate_decimal".into(), "substitute_and_evaluate".into(),
            "prove_equivalent".into(),
            "matrix_determinant".into(), "matrix_inverse".into(), "matrix_rank".into(),
            "matrix_trace".into(), "matrix_transpose".into(), "matrix_add".into(),
            "matrix_subtract".into(), "matrix_multiply".into(), "matrix_solve".into(),
        ],
        domains: vec![
            "exact arithmetic".into(), "symbolic algebra".into(),
            "scalar expressions".into(), "differential and integral calculus".into(),
            "equation solving".into(), "linear algebra".into(), "real and complex expressions".into(),
        ],
        resource_limits: vec![
            "At most 512 Math IR expression nodes and 64 nesting levels".into(),
            "At most 32 declared variables, 4096 expression-source bytes and 32x32 matrix dimensions".into(),
            "Derivative order 1..=16; decimal precision 1..=100 digits".into(),
            "A fresh symbolic context is created for each request".into(),
        ],
        not_yet_exposed: vec![
            "vector operations".into(), "probability and statistics".into(),
            "units and dimensional analysis".into(), "ODE systems and transforms".into(),
            "optimization and number theory".into(), "geometry, tensor algebra and PDE solving".into(),
        ],
    }
}

pub fn execute(problem: MathProblem) -> MathResult {
    let operation = problem.goal.name().to_owned();
    let problem_id = problem.problem_id.clone();
    if let Err(error) = problem.validate() {
        return rejected(problem_id, operation, String::new(), error);
    }

    let input = target_summary(&problem.target);
    let context = Context::new();
    let mut assumption_labels = Vec::new();

    for variable in &problem.variables {
        let assumptions: Vec<Assumption> = variable
            .assumptions
            .iter()
            .map(to_backend_assumption)
            .collect();
        match context.symbol_with(&variable.name, &assumptions) {
            Ok(_) => assumption_labels.push(if variable.assumptions.is_empty() {
                format!("{}: unconstrained", variable.name)
            } else {
                format!("{}: {:?}", variable.name, variable.assumptions)
            }),
            Err(error) => {
                return failed(
                    problem_id,
                    operation,
                    input,
                    format!("invalid assumptions for {}: {error}", variable.name),
                    "symbol assumption validation",
                    assumption_labels,
                )
            }
        }
    }

    match execute_validated(&context, &problem, input.clone(), assumption_labels) {
        Ok(result) => result,
        Err(error) => failed(
            problem_id,
            operation,
            input,
            error,
            "Symplex symbolic backend",
            Vec::new(),
        ),
    }
}

fn execute_validated(
    context: &Context,
    problem: &MathProblem,
    input: String,
    assumptions: Vec<String>,
) -> Result<MathResult, String> {
    let problem_id = problem.problem_id.clone();
    let operation = problem.goal.name().to_owned();

    if let MathTarget::Matrix { rows } = &problem.target {
        return execute_matrix_target(context, problem, rows, input, assumptions);
    }

    let expression = match &problem.target {
        MathTarget::Expression { expression } => Some(parse_expr(context, expression)?),
        MathTarget::Equation { lhs, rhs, .. } => {
            Some(parse_expr(context, lhs)? - parse_expr(context, rhs)?)
        }
        MathTarget::Matrix { .. } | MathTarget::Vector { .. } | MathTarget::DataSet { .. } => {
            return Ok(unavailable_target(
                problem_id,
                operation,
                input,
                problem.target.kind_name(),
            ));
        }
    };
    let expression = match expression {
        Some(value) => value,
        None => return Err("Math IR target did not produce a scalar expression".into()),
    };

    let mut limitations = vec![
        "Computer-algebra output is not a proof-assistant certificate.".into(),
        "The current adapter exposes scalar expressions and equations; matrix, statistics and engineering adapters are not connected yet.".into(),
    ];

    match &problem.goal {
        MathGoal::Simplify => {
            let result = expression.simplify();
            let status = if result.has_unevaluated() {
                MathStatus::Unverified
            } else {
                MathStatus::PartiallyVerified
            };
            Ok(expression_result(
                problem_id,
                operation,
                input,
                &result,
                status,
                "Symplex exact symbolic simplification",
                assumptions,
                limitations,
            ))
        }
        MathGoal::Expand => {
            let result = expression.expand();
            let status = if result.has_unevaluated() {
                MathStatus::Unverified
            } else {
                MathStatus::PartiallyVerified
            };
            Ok(expression_result(
                problem_id,
                operation,
                input,
                &result,
                status,
                "Symplex symbolic expansion",
                assumptions,
                limitations,
            ))
        }
        MathGoal::Factor { variable } => {
            let symbol = context.symbol(variable);
            let result = expression.factor(&symbol);
            let status = if result.has_unevaluated() {
                MathStatus::Unverified
            } else {
                MathStatus::PartiallyVerified
            };
            Ok(expression_result(
                problem_id,
                operation,
                input,
                &result,
                status,
                "Symplex symbolic factorization",
                assumptions,
                limitations,
            ))
        }
        MathGoal::Differentiate { variable, order } => {
            let symbol = context.symbol(variable);
            let result = expression.diff_n(&symbol, *order as usize);
            let status = if result.has_unevaluated() {
                MathStatus::Unverified
            } else {
                MathStatus::PartiallyVerified
            };
            Ok(expression_result(
                problem_id,
                operation,
                input,
                &result,
                status,
                "Symplex exact symbolic differentiation",
                assumptions,
                limitations,
            ))
        }
        MathGoal::Integrate { variable } => {
            let symbol = context.symbol(variable);
            match expression.try_integrate(&symbol) {
                Ok(result) => {
                    let reverse_check = result.diff(&symbol).equals(&expression);
                    let status = if reverse_check == Some(true) && !result.has_unevaluated() {
                        MathStatus::PartiallyVerified
                    } else {
                        MathStatus::Unverified
                    };
                    if reverse_check != Some(true) {
                        limitations.push("Differentiating the returned antiderivative did not establish equality with the integrand.".into());
                    }
                    Ok(expression_result(
                        problem_id,
                        operation,
                        input,
                        &result,
                        status,
                        "Symplex symbolic integration with derivative reverse-check",
                        assumptions,
                        limitations,
                    ))
                }
                Err(error) => Ok(failed(
                    problem_id,
                    operation,
                    input,
                    format!("no closed-form antiderivative was established: {error}"),
                    "Symplex symbolic integration",
                    assumptions,
                )),
            }
        }
        MathGoal::DefiniteIntegrate {
            variable,
            lower,
            upper,
        } => {
            let symbol = context.symbol(variable);
            let lower = parse_expr(context, lower)?;
            let upper = parse_expr(context, upper)?;
            match expression.try_integrate_definite(&symbol, &lower, &upper) {
                Ok(result) => {
                    let status = if result.has_unevaluated() {
                        MathStatus::Unverified
                    } else {
                        MathStatus::PartiallyVerified
                    };
                    Ok(expression_result(
                        problem_id,
                        operation,
                        input,
                        &result,
                        status,
                        "Symplex exact/improper definite integration",
                        assumptions,
                        limitations,
                    ))
                }
                Err(error) => Ok(failed(
                    problem_id,
                    operation,
                    input,
                    format!("definite integral was not returned as a finite closed form: {error}"),
                    "Symplex definite integration",
                    assumptions,
                )),
            }
        }
        MathGoal::NumericalDefiniteIntegrate {
            variable,
            lower,
            upper,
        } => {
            let symbol = context.symbol(variable);
            let lower = parse_expr(context, lower)?;
            let upper = parse_expr(context, upper)?;
            match expression.integrate_numeric(&symbol, &lower, &upper) {
                Ok(value) => {
                    limitations.push("Numerical quadrature is approximate; its error estimate is not a formal proof and narrow features may be missed.".into());
                    Ok(scalar_result(
                        problem_id,
                        operation,
                        input,
                        format!("{value:.16}"),
                        None,
                        MathStatus::PartiallyVerified,
                        "Symplex adaptive numerical quadrature",
                        assumptions,
                        limitations,
                        None,
                    ))
                }
                Err(error) => Ok(failed(
                    problem_id,
                    operation,
                    input,
                    format!("numerical quadrature did not establish a value: {error}"),
                    "Symplex adaptive numerical quadrature",
                    assumptions,
                )),
            }
        }
        MathGoal::Limit {
            variable,
            point,
            direction,
        } => {
            let symbol = context.symbol(variable);
            let point = parse_expr(context, point)?;
            let backend_direction = match direction {
                MathLimitDirection::Both => Direction::Both,
                MathLimitDirection::Left => Direction::Left,
                MathLimitDirection::Right => Direction::Right,
            };
            match expression.try_limit_dir(&symbol, &point, backend_direction) {
                Ok(result) => {
                    let status = if result.has_unevaluated() {
                        MathStatus::Unverified
                    } else {
                        MathStatus::PartiallyVerified
                    };
                    Ok(expression_result(
                        problem_id,
                        operation,
                        input,
                        &result,
                        status,
                        "Symplex symbolic limit engine",
                        assumptions,
                        limitations,
                    ))
                }
                Err(error) => Ok(failed(
                    problem_id,
                    operation,
                    input,
                    format!("limit was not established: {error}"),
                    "Symplex symbolic limit engine",
                    assumptions,
                )),
            }
        }
        MathGoal::Solve { variable } => {
            let symbol = context.symbol(variable);
            let (solutions, equation_sides) = match &problem.target {
                MathTarget::Equation {
                    lhs,
                    relation: MathRelation::Equal,
                    rhs,
                } => {
                    let lhs = parse_expr(context, lhs)?;
                    let rhs = parse_expr(context, rhs)?;
                    let equation = Equation::new(lhs.clone(), rhs.clone());
                    (
                        equation.solve(&symbol).map_err(|e| e.to_string())?,
                        Some((lhs, rhs)),
                    )
                }
                MathTarget::Expression { .. } => {
                    (expression.solve(&symbol).map_err(|e| e.to_string())?, None)
                }
                MathTarget::Equation { .. } => {
                    return Ok(failed(
                        problem_id,
                        operation,
                        input,
                        "only equality equations can be solved by this operation".into(),
                        "equation validation",
                        assumptions,
                    ));
                }
                _ => {
                    return Ok(unavailable_target(
                        problem_id,
                        operation,
                        input,
                        problem.target.kind_name(),
                    ))
                }
            };
            let mut values: Vec<String> = solutions.iter().map(ToString::to_string).collect();
            values.sort();
            let all_candidates_checked = solutions.iter().all(|candidate| {
                let residual = if let Some((lhs, rhs)) = &equation_sides {
                    lhs.subs(&symbol, candidate) - rhs.subs(&symbol, candidate)
                } else {
                    expression.subs(&symbol, candidate)
                };
                residual.simplify().equals(&context.int(0)) == Some(true)
            });
            if !all_candidates_checked {
                limitations.push("At least one returned root did not pass exact substitution into the original equation.".into());
            }
            limitations.push("A finite candidate list is not by itself a proof that every possible solution has been found.".into());
            let status = if all_candidates_checked && !solutions.is_empty() {
                MathStatus::PartiallyVerified
            } else {
                MathStatus::Unverified
            };
            Ok(scalar_result(
                problem_id,
                operation,
                input,
                format!("[{}]", values.join(", ")),
                None,
                status,
                "Symplex equation solver with exact candidate substitution checks",
                assumptions,
                limitations,
                None,
            ))
        }
        MathGoal::EvaluateDecimal { digits } => match expression.eval_decimal(*digits) {
            Ok(value) => {
                limitations.push(
                    "Decimal evaluation is numerical output, not a symbolic identity proof.".into(),
                );
                Ok(scalar_result(
                    problem_id,
                    operation,
                    input,
                    value,
                    None,
                    MathStatus::PartiallyVerified,
                    "Symplex arbitrary-precision decimal evaluation",
                    assumptions,
                    limitations,
                    None,
                ))
            }
            Err(error) => Ok(failed(
                problem_id,
                operation,
                input,
                format!("expression could not be evaluated to {digits} digits: {error}"),
                "Symplex arbitrary-precision evaluation",
                assumptions,
            )),
        },
        MathGoal::SubstituteAndEvaluate {
            substitutions,
            digits,
        } => {
            let mut substituted = expression.clone();
            for (name, value) in substitutions {
                let symbol = context.symbol(name);
                let value = parse_expr(context, value)?;
                substituted = substituted.subs(&symbol, &value);
            }
            match substituted.eval_decimal(*digits) {
                Ok(value) => {
                    limitations.push("Decimal evaluation after substitution is numerical output, not a symbolic identity proof.".into());
                    Ok(scalar_result(
                        problem_id,
                        operation,
                        input,
                        value,
                        None,
                        MathStatus::PartiallyVerified,
                        "Symplex exact substitution followed by arbitrary-precision evaluation",
                        assumptions,
                        limitations,
                        None,
                    ))
                }
                Err(error) => Ok(failed(
                    problem_id,
                    operation,
                    input,
                    format!(
                        "substituted expression could not be evaluated to {digits} digits: {error}"
                    ),
                    "Symplex substitution/evaluation",
                    assumptions,
                )),
            }
        }
        MathGoal::ProveEquivalent { other } => {
            let other = parse_expr(context, other)?;
            match expression.equals(&other) {
                Some(true) => {
                    limitations.push("This is a symbolic CAS equality decision, not a proof-assistant certificate.".into());
                    Ok(scalar_result(
                        problem_id,
                        operation,
                        input,
                        "equivalent".into(),
                        None,
                        MathStatus::Verified,
                        "Symplex exact symbolic equality query",
                        assumptions,
                        limitations,
                        None,
                    ))
                }
                Some(false) => {
                    limitations.push("The backend established non-equivalence but did not return a human-readable counterexample.".into());
                    Ok(scalar_result(
                        problem_id,
                        operation,
                        input,
                        "not_equivalent".into(),
                        None,
                        MathStatus::Verified,
                        "Symplex exact symbolic equality query",
                        assumptions,
                        limitations,
                        None,
                    ))
                }
                None => {
                    limitations.push(
                        "The equality query was undecidable; unknown is not treated as false."
                            .into(),
                    );
                    Ok(scalar_result(
                        problem_id,
                        operation,
                        input,
                        "unknown".into(),
                        None,
                        MathStatus::Unverified,
                        "Symplex three-valued symbolic equality query",
                        assumptions,
                        limitations,
                        None,
                    ))
                }
            }
        }
        _ => Ok(unavailable_target(
            problem_id,
            operation,
            input,
            "matrix operation",
        )),
    }
}

fn execute_matrix_target(
    context: &Context,
    problem: &MathProblem,
    rows: &[Vec<MathExpr>],
    input: String,
    assumptions: Vec<String>,
) -> Result<MathResult, String> {
    let problem_id = problem.problem_id.clone();
    let operation = problem.goal.name().to_owned();
    let matrix = parse_matrix(context, rows)?;
    let limitations = vec![
        "Matrix results are computer-algebra outputs, not proof-assistant certificates.".into(),
        "The rank operation uses generic row reduction; undecidable pivots may make its rank an upper bound.".into(),
    ];

    match &problem.goal {
        MathGoal::MatrixDeterminant => {
            let result = matrix.det().map_err(|error| error.to_string())?;
            Ok(expression_result(
                problem_id,
                operation,
                input,
                &result,
                MathStatus::PartiallyVerified,
                "Symplex exact matrix determinant",
                assumptions,
                limitations,
            ))
        }
        MathGoal::MatrixInverse => {
            let result = matrix.inv().map_err(|error| error.to_string())?;
            Ok(matrix_result(
                problem_id,
                operation,
                input,
                &result,
                MathStatus::PartiallyVerified,
                "Symplex exact matrix inverse",
                assumptions,
                limitations,
            ))
        }
        MathGoal::MatrixRank => {
            let rank = matrix.rank();
            Ok(scalar_result(
                problem_id,
                operation,
                input,
                rank.to_string(),
                None,
                MathStatus::PartiallyVerified,
                "Symplex generic row-reduction rank",
                assumptions,
                limitations,
                None,
            ))
        }
        MathGoal::MatrixTrace => {
            let result = matrix.trace().map_err(|error| error.to_string())?;
            Ok(expression_result(
                problem_id,
                operation,
                input,
                &result,
                MathStatus::PartiallyVerified,
                "Symplex exact matrix trace",
                assumptions,
                limitations,
            ))
        }
        MathGoal::MatrixTranspose => {
            let result = matrix.transpose();
            Ok(matrix_result(
                problem_id,
                operation,
                input,
                &result,
                MathStatus::PartiallyVerified,
                "Symplex matrix transpose",
                assumptions,
                limitations,
            ))
        }
        MathGoal::MatrixAdd { other } => {
            let other = parse_matrix(context, other)?;
            let result = matrix.add(&other).map_err(|error| error.to_string())?;
            Ok(matrix_result(
                problem_id,
                operation,
                input,
                &result,
                MathStatus::PartiallyVerified,
                "Symplex exact matrix addition",
                assumptions,
                limitations,
            ))
        }
        MathGoal::MatrixSubtract { other } => {
            let other = parse_matrix(context, other)?;
            let result = matrix.sub(&other).map_err(|error| error.to_string())?;
            Ok(matrix_result(
                problem_id,
                operation,
                input,
                &result,
                MathStatus::PartiallyVerified,
                "Symplex exact matrix subtraction",
                assumptions,
                limitations,
            ))
        }
        MathGoal::MatrixMultiply { other } => {
            let other = parse_matrix(context, other)?;
            let result = matrix.matmul(&other).map_err(|error| error.to_string())?;
            Ok(matrix_result(
                problem_id,
                operation,
                input,
                &result,
                MathStatus::PartiallyVerified,
                "Symplex exact matrix multiplication",
                assumptions,
                limitations,
            ))
        }
        MathGoal::MatrixSolve { rhs } => {
            let rhs = parse_matrix(context, rhs)?;
            let solution = matrix.solve(&rhs).map_err(|error| error.to_string())?;
            let reconstructed = matrix
                .matmul(&solution)
                .map_err(|error| error.to_string())?;
            let check = matrices_equivalent(&reconstructed, &rhs);
            let status = if check == Some(true) {
                MathStatus::PartiallyVerified
            } else {
                MathStatus::Unverified
            };
            let mut notes = limitations;
            notes.push("The returned solution is checked by substitution; this does not independently prove uniqueness or describe every solution when free variables exist.".into());
            if check != Some(true) {
                notes.push("Substituting the returned matrix did not establish A·X = B.".into());
            }
            Ok(matrix_result(
                problem_id,
                operation,
                input,
                &solution,
                status,
                "Symplex linear-system solver with matrix substitution check",
                assumptions,
                notes,
            ))
        }
        _ => Ok(unavailable_target(
            problem_id,
            operation,
            input,
            "matrix operation",
        )),
    }
}

fn parse_matrix(context: &Context, rows: &[Vec<MathExpr>]) -> Result<Matrix, String> {
    let mut parsed = Vec::with_capacity(rows.len());
    for row in rows {
        let mut parsed_row = Vec::with_capacity(row.len());
        for entry in row {
            parsed_row.push(parse_expr(context, entry)?);
        }
        parsed.push(parsed_row);
    }
    Matrix::new(parsed).map_err(|error| format!("invalid matrix: {error}"))
}

fn matrices_equivalent(left: &Matrix, right: &Matrix) -> Option<bool> {
    if left.shape() != right.shape() {
        return Some(false);
    }
    let (rows, columns) = left.shape();
    let mut unknown = false;
    for row in 0..rows {
        for column in 0..columns {
            match left.get(row, column).equals(right.get(row, column)) {
                Some(true) => {}
                Some(false) => return Some(false),
                None => unknown = true,
            }
        }
    }
    if unknown {
        None
    } else {
        Some(true)
    }
}

fn matrix_result(
    problem_id: Option<String>,
    operation: String,
    input: String,
    result: &Matrix,
    status: MathStatus,
    method: &str,
    assumptions: Vec<String>,
    limitations: Vec<String>,
) -> MathResult {
    scalar_result(
        problem_id,
        operation,
        input,
        format!("{result}"),
        Some(result.to_latex()),
        status,
        method,
        assumptions,
        limitations,
        None,
    )
}

fn parse_expr(context: &Context, expression: &MathExpr) -> Result<Ex, String> {
    let source = expression.to_symplex_source()?;
    context
        .parse(&source)
        .map_err(|error| format!("could not parse Math IR expression {source}: {error}"))
}

fn to_backend_assumption(value: &MathAssumption) -> Assumption {
    match value {
        MathAssumption::Real => Assumption::Real,
        MathAssumption::Complex => Assumption::Complex,
        MathAssumption::Rational => Assumption::Rational,
        MathAssumption::Integer => Assumption::Integer,
        MathAssumption::Algebraic => Assumption::Algebraic,
        MathAssumption::Transcendental => Assumption::Transcendental,
        MathAssumption::Irrational => Assumption::Irrational,
        MathAssumption::Imaginary => Assumption::Imaginary,
        MathAssumption::Positive => Assumption::Positive,
        MathAssumption::Negative => Assumption::Negative,
        MathAssumption::NonNegative => Assumption::NonNegative,
        MathAssumption::NonPositive => Assumption::NonPositive,
        MathAssumption::Zero => Assumption::Zero,
        MathAssumption::NonZero => Assumption::NonZero,
        MathAssumption::Even => Assumption::Even,
        MathAssumption::Odd => Assumption::Odd,
        MathAssumption::Prime => Assumption::Prime,
        MathAssumption::Composite => Assumption::Composite,
        MathAssumption::Finite => Assumption::Finite,
        MathAssumption::Infinite => Assumption::Infinite,
    }
}

fn target_summary(target: &MathTarget) -> String {
    match target {
        MathTarget::Expression { expression } => expression
            .to_symplex_source()
            .unwrap_or_else(|_| "<invalid expression>".into()),
        MathTarget::Equation { lhs, relation, rhs } => {
            let relation = match relation {
                MathRelation::Equal => "=",
                MathRelation::NotEqual => "!=",
                MathRelation::Less => "<",
                MathRelation::LessOrEqual => "<=",
                MathRelation::Greater => ">",
                MathRelation::GreaterOrEqual => ">=",
            };
            format!(
                "{} {relation} {}",
                lhs.to_symplex_source()
                    .unwrap_or_else(|_| "<invalid lhs>".into()),
                rhs.to_symplex_source()
                    .unwrap_or_else(|_| "<invalid rhs>".into())
            )
        }
        other => format!("<{} target>", other.kind_name()),
    }
}

fn expression_result(
    problem_id: Option<String>,
    operation: String,
    input: String,
    result: &Ex,
    status: MathStatus,
    method: &str,
    assumptions: Vec<String>,
    limitations: Vec<String>,
) -> MathResult {
    scalar_result(
        problem_id,
        operation,
        input,
        format!("{result}"),
        Some(result.to_latex()),
        status,
        method,
        assumptions,
        limitations,
        None,
    )
}

fn scalar_result(
    problem_id: Option<String>,
    operation: String,
    input: String,
    output: String,
    output_latex: Option<String>,
    status: MathStatus,
    method: &str,
    assumptions: Vec<String>,
    limitations: Vec<String>,
    error: Option<String>,
) -> MathResult {
    MathResult {
        schema_version: MATH_IR_SCHEMA_VERSION,
        problem_id,
        operation,
        status,
        engine: ENGINE_NAME.into(),
        engine_version: ENGINE_VERSION.into(),
        input,
        output: Some(output),
        output_latex,
        method: method.into(),
        assumptions,
        limitations,
        error,
    }
}

fn rejected(
    problem_id: Option<String>,
    operation: String,
    input: String,
    error: String,
) -> MathResult {
    MathResult {
        schema_version: MATH_IR_SCHEMA_VERSION,
        problem_id,
        operation,
        status: MathStatus::Rejected,
        engine: ENGINE_NAME.into(),
        engine_version: ENGINE_VERSION.into(),
        input,
        output: None,
        output_latex: None,
        method: "Math IR validation".into(),
        assumptions: Vec::new(),
        limitations: Vec::new(),
        error: Some(error),
    }
}

fn failed(
    problem_id: Option<String>,
    operation: String,
    input: String,
    error: String,
    method: &str,
    assumptions: Vec<String>,
) -> MathResult {
    MathResult {
        schema_version: MATH_IR_SCHEMA_VERSION,
        problem_id,
        operation,
        status: MathStatus::Unverified,
        engine: ENGINE_NAME.into(),
        engine_version: ENGINE_VERSION.into(),
        input,
        output: None,
        output_latex: None,
        method: method.into(),
        assumptions,
        limitations: vec!["A backend refusal or computation error is not proof that no mathematical answer exists.".into()],
        error: Some(error),
    }
}

fn unavailable_target(
    problem_id: Option<String>,
    operation: String,
    input: String,
    target_kind: &str,
) -> MathResult {
    MathResult {
        schema_version: MATH_IR_SCHEMA_VERSION,
        problem_id,
        operation,
        status: MathStatus::Unverified,
        engine: ENGINE_NAME.into(),
        engine_version: ENGINE_VERSION.into(),
        input,
        output: None,
        output_latex: None,
        method: "Math IR target dispatch".into(),
        assumptions: Vec::new(),
        limitations: vec![format!("{target_kind} is defined in Math IR v1 but is not yet connected to a backend operation.")],
        error: Some(format!("no {target_kind} operation adapter is currently exposed")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::math::ir::{
        MathConstant, MathExpr, MathGoal, MathProblem, MathSource, MathVariable,
    };

    fn symbol(name: &str) -> MathExpr {
        MathExpr::Symbol { name: name.into() }
    }
    fn integer(value: &str) -> MathExpr {
        MathExpr::Integer {
            value: value.into(),
        }
    }
    fn power(base: MathExpr, exponent: MathExpr) -> MathExpr {
        MathExpr::Power {
            base: Box::new(base),
            exponent: Box::new(exponent),
        }
    }
    fn function(name: &str, argument: MathExpr) -> MathExpr {
        MathExpr::Function {
            name: name.into(),
            arguments: vec![argument],
        }
    }
    fn problem(expression: MathExpr, goal: MathGoal) -> MathProblem {
        MathProblem {
            schema_version: MATH_IR_SCHEMA_VERSION,
            problem_id: Some("test-math".into()),
            target: MathTarget::Expression { expression },
            goal,
            variables: vec![MathVariable {
                name: "x".into(),
                assumptions: vec![MathAssumption::Real],
            }],
            source: Some(MathSource::ModelStructured),
        }
    }

    #[test]
    fn exact_rational_arithmetic_simplifies_without_float_rounding() {
        let expression = MathExpr::Add {
            terms: vec![
                MathExpr::Rational {
                    numerator: "1".into(),
                    denominator: "3".into(),
                },
                MathExpr::Rational {
                    numerator: "1".into(),
                    denominator: "6".into(),
                },
            ],
        };
        let result = execute(problem(expression, MathGoal::Simplify));
        assert!(matches!(result.status, MathStatus::PartiallyVerified));
        assert_eq!(result.output.as_deref(), Some("1/2"));
    }

    #[test]
    fn symbolic_differentiation_handles_chain_rule() {
        let result = execute(problem(
            function("sin", power(symbol("x"), integer("2"))),
            MathGoal::Differentiate {
                variable: "x".into(),
                order: 1,
            },
        ));
        assert!(matches!(result.status, MathStatus::PartiallyVerified));
        assert!(result.output.as_deref().unwrap_or_default().contains("cos"));
    }

    #[test]
    fn integration_is_reverse_checked_by_differentiation() {
        let result = execute(problem(
            power(symbol("x"), integer("2")),
            MathGoal::Integrate {
                variable: "x".into(),
            },
        ));
        assert!(matches!(result.status, MathStatus::PartiallyVerified));
        assert!(result.output.as_deref().unwrap_or_default().contains("x"));
    }

    #[test]
    fn equation_roots_are_substituted_back() {
        let expression = MathExpr::Add {
            terms: vec![power(symbol("x"), integer("2")), integer("-4")],
        };
        let result = execute(problem(
            expression,
            MathGoal::Solve {
                variable: "x".into(),
            },
        ));
        assert!(matches!(result.status, MathStatus::PartiallyVerified));
        assert!(result.output.as_deref().unwrap_or_default().contains("-2"));
        assert!(result.output.as_deref().unwrap_or_default().contains("2"));
    }

    #[test]
    fn equivalent_expression_uses_three_valued_result() {
        let left = power(
            MathExpr::Add {
                terms: vec![symbol("x"), integer("1")],
            },
            integer("2"),
        );
        let right = MathExpr::Add {
            terms: vec![
                power(symbol("x"), integer("2")),
                MathExpr::Multiply {
                    factors: vec![integer("2"), symbol("x")],
                },
                integer("1"),
            ],
        };
        let result = execute(problem(left, MathGoal::ProveEquivalent { other: right }));
        assert!(matches!(result.status, MathStatus::Verified));
        assert_eq!(result.output.as_deref(), Some("equivalent"));
    }

    fn matrix_problem(rows: Vec<Vec<MathExpr>>, goal: MathGoal) -> MathProblem {
        MathProblem {
            schema_version: MATH_IR_SCHEMA_VERSION,
            problem_id: Some("matrix-test".into()),
            target: MathTarget::Matrix { rows },
            goal,
            variables: Vec::new(),
            source: None,
        }
    }

    #[test]
    fn matrix_determinant_and_inverse_use_exact_arithmetic() {
        let rows = vec![
            vec![integer("1"), integer("2")],
            vec![integer("3"), integer("4")],
        ];
        let determinant = execute(matrix_problem(rows.clone(), MathGoal::MatrixDeterminant));
        assert_eq!(determinant.output.as_deref(), Some("-2"));
        let inverse = execute(matrix_problem(rows, MathGoal::MatrixInverse));
        assert!(matches!(inverse.status, MathStatus::PartiallyVerified));
        assert!(inverse.output.as_deref().unwrap_or_default().contains("-2"));
    }

    #[test]
    fn matrix_multiply_and_linear_solve_are_substitution_checked() {
        let a = vec![
            vec![integer("2"), integer("1")],
            vec![integer("1"), integer("3")],
        ];
        let rhs = vec![vec![integer("5")], vec![integer("10")]];
        let product = execute(matrix_problem(
            vec![
                vec![integer("1"), integer("2")],
                vec![integer("3"), integer("4")],
            ],
            MathGoal::MatrixMultiply { other: rhs.clone() },
        ));
        assert!(matches!(product.status, MathStatus::PartiallyVerified));
        assert!(product.output.as_deref().unwrap_or_default().contains("25"));
        assert!(product.output.as_deref().unwrap_or_default().contains("55"));
        let solution = execute(matrix_problem(a, MathGoal::MatrixSolve { rhs }));
        assert!(matches!(solution.status, MathStatus::PartiallyVerified));
        assert!(solution.output.as_deref().unwrap_or_default().contains("1"));
        assert!(solution.output.as_deref().unwrap_or_default().contains("3"));
    }

    #[test]
    fn matrix_rank_trace_and_transpose_are_available() {
        let rows = vec![
            vec![integer("1"), integer("2")],
            vec![integer("2"), integer("4")],
        ];
        let rank = execute(matrix_problem(rows.clone(), MathGoal::MatrixRank));
        assert_eq!(rank.output.as_deref(), Some("1"));
        let trace = execute(matrix_problem(rows.clone(), MathGoal::MatrixTrace));
        assert_eq!(trace.output.as_deref(), Some("5"));
        let transpose = execute(matrix_problem(rows, MathGoal::MatrixTranspose));
        assert!(transpose.output_latex.is_some());
        assert!(transpose
            .output
            .as_deref()
            .unwrap_or_default()
            .contains("1"));
    }

    #[test]
    fn matrix_target_is_not_misrepresented_as_a_scalar_answer() {
        let p = MathProblem {
            schema_version: MATH_IR_SCHEMA_VERSION,
            problem_id: None,
            target: MathTarget::Matrix {
                rows: vec![
                    vec![integer("1"), integer("2")],
                    vec![integer("3"), integer("4")],
                ],
            },
            goal: MathGoal::Simplify,
            variables: Vec::new(),
            source: None,
        };
        let result = execute(p);
        assert!(matches!(result.status, MathStatus::Unverified));
        assert!(result
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("matrix"));
    }

    #[test]
    fn assumptions_are_carried_into_the_symbolic_context() {
        let p = MathProblem {
            schema_version: MATH_IR_SCHEMA_VERSION,
            problem_id: None,
            target: MathTarget::Expression {
                expression: function("sqrt", power(symbol("x"), integer("2"))),
            },
            goal: MathGoal::Simplify,
            variables: vec![MathVariable {
                name: "x".into(),
                assumptions: vec![MathAssumption::Real, MathAssumption::Positive],
            }],
            source: None,
        };
        let result = execute(p);
        assert!(matches!(result.status, MathStatus::PartiallyVerified));
    }

    #[test]
    fn invalid_identifiers_are_rejected_before_backend_parsing() {
        let result = execute(problem(
            MathExpr::Symbol {
                name: "x;exit".into(),
            },
            MathGoal::Simplify,
        ));
        assert!(matches!(result.status, MathStatus::Rejected));
    }

    #[test]
    fn decimal_evaluation_is_marked_as_numerical() {
        let result = execute(problem(
            MathExpr::Constant {
                name: MathConstant::Pi,
            },
            MathGoal::EvaluateDecimal { digits: 20 },
        ));
        assert!(matches!(result.status, MathStatus::PartiallyVerified));
        assert!(result
            .output
            .as_deref()
            .unwrap_or_default()
            .starts_with("3.14159"));
    }

    #[test]
    fn definite_integral_returns_exact_rational_result() {
        let result = execute(problem(
            power(symbol("x"), integer("2")),
            MathGoal::DefiniteIntegrate {
                variable: "x".into(),
                lower: integer("0"),
                upper: integer("1"),
            },
        ));
        assert!(matches!(result.status, MathStatus::PartiallyVerified));
        assert_eq!(result.output.as_deref(), Some("1/3"));
    }

    #[test]
    fn removable_singularity_limit_is_computed_symbolically() {
        let expression = MathExpr::Multiply {
            factors: vec![
                function("sin", symbol("x")),
                power(symbol("x"), integer("-1")),
            ],
        };
        let result = execute(problem(
            expression,
            MathGoal::Limit {
                variable: "x".into(),
                point: integer("0"),
                direction: MathLimitDirection::Both,
            },
        ));
        assert!(matches!(result.status, MathStatus::PartiallyVerified));
        assert_eq!(result.output.as_deref(), Some("1"));
    }

    #[test]
    fn substitutions_are_exact_before_decimal_evaluation() {
        let mut substitutions = std::collections::BTreeMap::new();
        substitutions.insert("x".into(), integer("3"));
        let result = execute(problem(
            power(symbol("x"), integer("2")),
            MathGoal::SubstituteAndEvaluate {
                substitutions,
                digits: 16,
            },
        ));
        assert!(matches!(result.status, MathStatus::PartiallyVerified));
        assert_eq!(result.output.as_deref(), Some("9"));
    }

    #[test]
    fn equation_target_is_solved_as_lhs_equals_rhs() {
        let p = MathProblem {
            schema_version: MATH_IR_SCHEMA_VERSION,
            problem_id: None,
            target: MathTarget::Equation {
                lhs: power(symbol("x"), integer("2")),
                relation: MathRelation::Equal,
                rhs: integer("4"),
            },
            goal: MathGoal::Solve {
                variable: "x".into(),
            },
            variables: vec![MathVariable {
                name: "x".into(),
                assumptions: vec![MathAssumption::Real],
            }],
            source: None,
        };
        let result = execute(p);
        assert!(matches!(result.status, MathStatus::PartiallyVerified));
        assert!(result.output.as_deref().unwrap_or_default().contains("-2"));
        assert!(result.output.as_deref().unwrap_or_default().contains("2"));
    }

    #[test]
    fn one_sided_limits_are_distinguished() {
        let expression = power(symbol("x"), integer("-1"));
        let right = execute(problem(
            expression.clone(),
            MathGoal::Limit {
                variable: "x".into(),
                point: integer("0"),
                direction: MathLimitDirection::Right,
            },
        ));
        let left = execute(problem(
            expression,
            MathGoal::Limit {
                variable: "x".into(),
                point: integer("0"),
                direction: MathLimitDirection::Left,
            },
        ));
        let right_value = right.output.unwrap_or_default();
        let left_value = left.output.unwrap_or_default();
        assert_ne!(right_value, left_value);
        assert!(
            right_value.contains("oo") || right_value.contains("∞") || right_value.contains("inf"),
            "unexpected right-hand limit: {right_value}"
        );
        assert!(
            left_value.contains("oo") || left_value.contains("∞") || left_value.contains("inf"),
            "unexpected left-hand limit: {left_value}"
        );
    }

    #[test]
    fn contradictory_symbol_assumptions_are_rejected_without_panicking() {
        let p = MathProblem {
            schema_version: MATH_IR_SCHEMA_VERSION,
            problem_id: None,
            target: MathTarget::Expression {
                expression: symbol("x"),
            },
            goal: MathGoal::Simplify,
            variables: vec![MathVariable {
                name: "x".into(),
                assumptions: vec![MathAssumption::Positive, MathAssumption::Negative],
            }],
            source: None,
        };
        let result = execute(p);
        assert!(matches!(result.status, MathStatus::Unverified));
        assert!(result.error.is_some());
    }
}
