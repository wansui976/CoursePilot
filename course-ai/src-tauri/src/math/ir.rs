use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const MATH_IR_SCHEMA_VERSION: u16 = 1;
pub const MAX_EXPR_NODES: usize = 512;
pub const MAX_EXPR_DEPTH: usize = 64;
pub const MAX_EXPRESSION_SOURCE_CHARS: usize = 4096;
pub const MAX_VARIABLES: usize = 32;
pub const MAX_PRECISION_DIGITS: u32 = 100;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MathProblem {
    pub schema_version: u16,
    #[serde(default)]
    pub problem_id: Option<String>,
    pub target: MathTarget,
    pub goal: MathGoal,
    #[serde(default)]
    pub variables: Vec<MathVariable>,
    #[serde(default)]
    pub source: Option<MathSource>,
}

impl MathProblem {
    pub fn validate(&self) -> Result<(), String> {
        if self.schema_version != MATH_IR_SCHEMA_VERSION {
            return Err(format!(
                "unsupported Math IR schema version {}; expected {}",
                self.schema_version, MATH_IR_SCHEMA_VERSION
            ));
        }
        if self
            .problem_id
            .as_ref()
            .is_some_and(|id| id.chars().count() > 128)
        {
            return Err("problem_id exceeds 128 characters".into());
        }
        if self.variables.len() > MAX_VARIABLES {
            return Err(format!("at most {MAX_VARIABLES} variables are allowed"));
        }
        let mut names = std::collections::HashSet::new();
        for variable in &self.variables {
            validate_identifier(&variable.name)?;
            if !names.insert(variable.name.as_str()) {
                return Err(format!("duplicate variable: {}", variable.name));
            }
            if variable.assumptions.len() > 24 {
                return Err(format!(
                    "too many assumptions for variable {}",
                    variable.name
                ));
            }
        }
        let mut nodes = 0;
        self.target.validate(&mut nodes, 0)?;
        self.goal.validate(&mut nodes, 0)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum MathTarget {
    Expression {
        expression: MathExpr,
    },
    Equation {
        lhs: MathExpr,
        relation: MathRelation,
        rhs: MathExpr,
    },
    Matrix {
        rows: Vec<Vec<MathExpr>>,
    },
    Vector {
        entries: Vec<MathExpr>,
    },
    DataSet {
        values: Vec<MathExpr>,
    },
}

impl MathTarget {
    fn validate(&self, nodes: &mut usize, depth: usize) -> Result<(), String> {
        match self {
            Self::Expression { expression } => expression.validate(nodes, depth + 1),
            Self::Equation { lhs, rhs, .. } => {
                lhs.validate(nodes, depth + 1)?;
                rhs.validate(nodes, depth + 1)
            }
            Self::Matrix { rows } => validate_matrix_rows(rows, nodes, depth + 1, "matrix"),
            Self::Vector { entries } => {
                if entries.is_empty() || entries.len() > 256 {
                    return Err("vector must have between 1 and 256 entries".into());
                }
                for entry in entries {
                    entry.validate(nodes, depth + 1)?;
                }
                Ok(())
            }
            Self::DataSet { values } => {
                if values.is_empty() || values.len() > 10_000 {
                    return Err("data set must have between 1 and 10000 values".into());
                }
                for value in values {
                    value.validate(nodes, depth + 1)?;
                }
                Ok(())
            }
        }
    }

    pub fn kind_name(&self) -> &'static str {
        match self {
            Self::Expression { .. } => "expression",
            Self::Equation { .. } => "equation",
            Self::Matrix { .. } => "matrix",
            Self::Vector { .. } => "vector",
            Self::DataSet { .. } => "data_set",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "node", rename_all = "snake_case", deny_unknown_fields)]
pub enum MathExpr {
    Integer {
        value: String,
    },
    Rational {
        numerator: String,
        denominator: String,
    },
    Decimal {
        value: String,
    },
    /// Restricted plain-math source accepted by the backend parser; no code or attribute syntax.
    Source {
        expression: String,
    },
    Symbol {
        name: String,
    },
    Constant {
        name: MathConstant,
    },
    Negate {
        operand: Box<MathExpr>,
    },
    Add {
        terms: Vec<MathExpr>,
    },
    Multiply {
        factors: Vec<MathExpr>,
    },
    Power {
        base: Box<MathExpr>,
        exponent: Box<MathExpr>,
    },
    Function {
        name: String,
        arguments: Vec<MathExpr>,
    },
}

impl MathExpr {
    fn validate(&self, nodes: &mut usize, depth: usize) -> Result<(), String> {
        if depth > MAX_EXPR_DEPTH {
            return Err(format!("expression nesting exceeds {MAX_EXPR_DEPTH}"));
        }
        *nodes += 1;
        if *nodes > MAX_EXPR_NODES {
            return Err(format!(
                "expression contains more than {MAX_EXPR_NODES} nodes"
            ));
        }
        match self {
            Self::Integer { value } => validate_integer(value),
            Self::Rational {
                numerator,
                denominator,
            } => {
                validate_integer(numerator)?;
                validate_integer(denominator)?;
                if integer_is_zero(denominator) {
                    return Err("rational denominator cannot be zero".into());
                }
                Ok(())
            }
            Self::Decimal { value } => validate_decimal(value),
            Self::Source { expression } => validate_math_source(expression),
            Self::Symbol { name } => validate_identifier(name),
            Self::Constant { .. } => Ok(()),
            Self::Negate { operand } => operand.validate(nodes, depth + 1),
            Self::Add { terms } => {
                if terms.is_empty() || terms.len() > 128 {
                    return Err("addition must contain between 1 and 128 terms".into());
                }
                for term in terms {
                    term.validate(nodes, depth + 1)?;
                }
                Ok(())
            }
            Self::Multiply { factors } => {
                if factors.is_empty() || factors.len() > 128 {
                    return Err("multiplication must contain between 1 and 128 factors".into());
                }
                for factor in factors {
                    factor.validate(nodes, depth + 1)?;
                }
                Ok(())
            }
            Self::Power { base, exponent } => {
                base.validate(nodes, depth + 1)?;
                exponent.validate(nodes, depth + 1)
            }
            Self::Function { name, arguments } => {
                validate_identifier(name)?;
                if arguments.is_empty() || arguments.len() > 16 {
                    return Err("function calls must contain between 1 and 16 arguments".into());
                }
                for argument in arguments {
                    argument.validate(nodes, depth + 1)?;
                }
                Ok(())
            }
        }
    }

    pub fn to_symplex_source(&self) -> Result<String, String> {
        let mut output = String::new();
        let mut nodes = 0;
        self.write_source(&mut output, &mut nodes, 0)?;
        if output.len() > MAX_EXPRESSION_SOURCE_CHARS {
            return Err(format!(
                "serialized expression exceeds {MAX_EXPRESSION_SOURCE_CHARS} bytes"
            ));
        }
        Ok(output)
    }

    fn write_source(
        &self,
        output: &mut String,
        nodes: &mut usize,
        depth: usize,
    ) -> Result<(), String> {
        if depth > MAX_EXPR_DEPTH {
            return Err(format!("expression nesting exceeds {MAX_EXPR_DEPTH}"));
        }
        *nodes += 1;
        if *nodes > MAX_EXPR_NODES {
            return Err(format!(
                "expression contains more than {MAX_EXPR_NODES} nodes"
            ));
        }
        match self {
            Self::Integer { value } => {
                validate_integer(value)?;
                output.push_str(value);
            }
            Self::Rational {
                numerator,
                denominator,
            } => {
                validate_integer(numerator)?;
                validate_integer(denominator)?;
                if denominator
                    .trim_start_matches(['+', '-'])
                    .chars()
                    .all(|c| c == '0')
                {
                    return Err("rational denominator cannot be zero".into());
                }
                output.push('(');
                output.push_str(numerator);
                output.push_str(")/(");
                output.push_str(denominator);
                output.push(')');
            }
            Self::Decimal { value } => {
                validate_decimal(value)?;
                output.push_str(value);
            }
            Self::Source { expression } => {
                validate_math_source(expression)?;
                output.push_str(expression);
            }
            Self::Symbol { name } => {
                validate_identifier(name)?;
                output.push_str(name);
            }
            Self::Constant { name } => output.push_str(match name {
                MathConstant::Pi => "pi",
                MathConstant::Euler => "e",
                MathConstant::ImaginaryUnit => "I",
                MathConstant::Infinity => "oo",
                MathConstant::NegativeInfinity => "-oo",
            }),
            Self::Negate { operand } => {
                output.push_str("-(");
                operand.write_source(output, nodes, depth + 1)?;
                output.push(')');
            }
            Self::Add { terms } => {
                if terms.is_empty() || terms.len() > 128 {
                    return Err("addition must contain between 1 and 128 terms".into());
                }
                output.push('(');
                for (index, term) in terms.iter().enumerate() {
                    if index > 0 {
                        output.push_str(" + ");
                    }
                    term.write_source(output, nodes, depth + 1)?;
                }
                output.push(')');
            }
            Self::Multiply { factors } => {
                if factors.is_empty() || factors.len() > 128 {
                    return Err("multiplication must contain between 1 and 128 factors".into());
                }
                output.push('(');
                for (index, factor) in factors.iter().enumerate() {
                    if index > 0 {
                        output.push_str(" * ");
                    }
                    factor.write_source(output, nodes, depth + 1)?;
                }
                output.push(')');
            }
            Self::Power { base, exponent } => {
                output.push('(');
                base.write_source(output, nodes, depth + 1)?;
                output.push_str(")^(");
                exponent.write_source(output, nodes, depth + 1)?;
                output.push(')');
            }
            Self::Function { name, arguments } => {
                validate_identifier(name)?;
                if arguments.is_empty() || arguments.len() > 16 {
                    return Err("function calls must contain between 1 and 16 arguments".into());
                }
                output.push_str(name);
                output.push('(');
                for (index, argument) in arguments.iter().enumerate() {
                    if index > 0 {
                        output.push_str(", ");
                    }
                    argument.write_source(output, nodes, depth + 1)?;
                }
                output.push(')');
            }
        }
        if output.len() > MAX_EXPRESSION_SOURCE_CHARS {
            return Err(format!(
                "serialized expression exceeds {MAX_EXPRESSION_SOURCE_CHARS} bytes"
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MathConstant {
    Pi,
    Euler,
    ImaginaryUnit,
    Infinity,
    NegativeInfinity,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum MathGoal {
    Simplify,
    Expand,
    Factor {
        variable: String,
    },
    Differentiate {
        variable: String,
        #[serde(default = "default_derivative_order")]
        order: u32,
    },
    Integrate {
        variable: String,
    },
    DefiniteIntegrate {
        variable: String,
        lower: MathExpr,
        upper: MathExpr,
    },
    NumericalDefiniteIntegrate {
        variable: String,
        lower: MathExpr,
        upper: MathExpr,
    },
    Limit {
        variable: String,
        point: MathExpr,
        #[serde(default)]
        direction: MathLimitDirection,
    },
    Solve {
        variable: String,
    },
    EvaluateDecimal {
        #[serde(default = "default_precision")]
        digits: u32,
    },
    SubstituteAndEvaluate {
        substitutions: BTreeMap<String, MathExpr>,
        #[serde(default = "default_precision")]
        digits: u32,
    },
    ProveEquivalent {
        other: MathExpr,
    },
    MatrixDeterminant,
    MatrixInverse,
    MatrixRank,
    MatrixTrace,
    MatrixTranspose,
    MatrixAdd {
        other: Vec<Vec<MathExpr>>,
    },
    MatrixSubtract {
        other: Vec<Vec<MathExpr>>,
    },
    MatrixMultiply {
        other: Vec<Vec<MathExpr>>,
    },
    MatrixSolve {
        rhs: Vec<Vec<MathExpr>>,
    },
}

impl MathGoal {
    fn validate(&self, nodes: &mut usize, depth: usize) -> Result<(), String> {
        let goal_result = match self {
            Self::Simplify | Self::Expand => Ok(()),
            Self::Factor { variable }
            | Self::Differentiate { variable, .. }
            | Self::Integrate { variable }
            | Self::DefiniteIntegrate { variable, .. }
            | Self::NumericalDefiniteIntegrate { variable, .. }
            | Self::Limit { variable, .. }
            | Self::Solve { variable } => {
                validate_identifier(variable)?;
                if let Self::Differentiate { order, .. } = self {
                    if *order == 0 || *order > 16 {
                        return Err("derivative order must be between 1 and 16".into());
                    }
                }
                Ok(())
            }
            Self::EvaluateDecimal { digits } => validate_precision(*digits),
            Self::SubstituteAndEvaluate {
                substitutions,
                digits,
            } => {
                validate_precision(*digits)?;
                if substitutions.len() > MAX_VARIABLES {
                    return Err(format!("at most {MAX_VARIABLES} substitutions are allowed"));
                }
                for (name, value) in substitutions {
                    validate_identifier(name)?;
                    value.validate(nodes, depth + 1)?;
                }
                Ok(())
            }
            Self::ProveEquivalent { other } => other.validate(nodes, depth + 1),
            Self::MatrixDeterminant
            | Self::MatrixInverse
            | Self::MatrixRank
            | Self::MatrixTrace
            | Self::MatrixTranspose => Ok(()),
            Self::MatrixAdd { other }
            | Self::MatrixSubtract { other }
            | Self::MatrixMultiply { other } => {
                validate_matrix_rows(other, nodes, depth + 1, "matrix operand")
            }
            Self::MatrixSolve { rhs } => {
                validate_matrix_rows(rhs, nodes, depth + 1, "right-hand-side matrix")
            }
        };
        goal_result?;
        match self {
            Self::DefiniteIntegrate { lower, upper, .. }
            | Self::NumericalDefiniteIntegrate { lower, upper, .. } => {
                lower.validate(nodes, depth + 1)?;
                upper.validate(nodes, depth + 1)
            }
            Self::Limit { point, .. } => point.validate(nodes, depth + 1),
            _ => Ok(()),
        }
    }

    pub fn name(&self) -> &'static str {
        match self {
            Self::Simplify => "simplify",
            Self::Expand => "expand",
            Self::Factor { .. } => "factor",
            Self::Differentiate { .. } => "differentiate",
            Self::Integrate { .. } => "integrate",
            Self::DefiniteIntegrate { .. } => "definite_integrate",
            Self::NumericalDefiniteIntegrate { .. } => "numerical_definite_integrate",
            Self::Limit { .. } => "limit",
            Self::Solve { .. } => "solve",
            Self::EvaluateDecimal { .. } => "evaluate_decimal",
            Self::SubstituteAndEvaluate { .. } => "substitute_and_evaluate",
            Self::ProveEquivalent { .. } => "prove_equivalent",
            Self::MatrixDeterminant => "matrix_determinant",
            Self::MatrixInverse => "matrix_inverse",
            Self::MatrixRank => "matrix_rank",
            Self::MatrixTrace => "matrix_trace",
            Self::MatrixTranspose => "matrix_transpose",
            Self::MatrixAdd { .. } => "matrix_add",
            Self::MatrixSubtract { .. } => "matrix_subtract",
            Self::MatrixMultiply { .. } => "matrix_multiply",
            Self::MatrixSolve { .. } => "matrix_solve",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MathLimitDirection {
    #[default]
    Both,
    Left,
    Right,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MathVariable {
    pub name: String,
    #[serde(default)]
    pub assumptions: Vec<MathAssumption>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MathAssumption {
    Real,
    Complex,
    Rational,
    Integer,
    Algebraic,
    Transcendental,
    Irrational,
    Imaginary,
    Positive,
    Negative,
    NonNegative,
    NonPositive,
    Zero,
    NonZero,
    Even,
    Odd,
    Prime,
    Composite,
    Finite,
    Infinite,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MathRelation {
    Equal,
    NotEqual,
    Less,
    LessOrEqual,
    Greater,
    GreaterOrEqual,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MathSource {
    UserText,
    Ocr,
    LatexConverted,
    ModelStructured,
    CourseMaterial,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MathStatus {
    Verified,
    PartiallyVerified,
    Unverified,
    Rejected,
}

#[derive(Debug, Clone, Serialize)]
pub struct MathResult {
    pub schema_version: u16,
    pub problem_id: Option<String>,
    pub operation: String,
    pub status: MathStatus,
    pub engine: String,
    pub engine_version: String,
    pub input: String,
    pub output: Option<String>,
    pub output_latex: Option<String>,
    pub method: String,
    pub assumptions: Vec<String>,
    pub limitations: Vec<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MathCapabilities {
    pub schema_version: u16,
    pub engine: String,
    pub engine_version: String,
    pub expression_model: String,
    pub operations: Vec<String>,
    pub domains: Vec<String>,
    pub resource_limits: Vec<String>,
    pub not_yet_exposed: Vec<String>,
}

fn validate_matrix_rows(
    rows: &[Vec<MathExpr>],
    nodes: &mut usize,
    depth: usize,
    label: &str,
) -> Result<(), String> {
    if rows.is_empty() || rows.len() > 32 {
        return Err(format!("{label} must have between 1 and 32 rows"));
    }
    let columns = rows[0].len();
    if columns == 0 || columns > 32 {
        return Err(format!("{label} must have between 1 and 32 columns"));
    }
    if rows.iter().any(|row| row.len() != columns) {
        return Err(format!("{label} rows must have equal length"));
    }
    for entry in rows.iter().flatten() {
        entry.validate(nodes, depth + 1)?;
    }
    Ok(())
}

pub fn validate_identifier(value: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 64 {
        return Err("symbol/function names must contain 1 to 64 ASCII characters".into());
    }
    let mut chars = value.chars();
    let first = chars.next().unwrap_or_default();
    if !first.is_ascii_alphabetic() {
        return Err(format!("invalid identifier: {value}"));
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return Err(format!("invalid identifier: {value}"));
    }
    Ok(())
}

fn validate_math_source(expression: &str) -> Result<(), String> {
    if expression.trim().is_empty() || expression.len() > MAX_EXPRESSION_SOURCE_CHARS {
        return Err(format!(
            "math source must contain 1 to {MAX_EXPRESSION_SOURCE_CHARS} bytes"
        ));
    }
    for character in expression.chars() {
        if !(character.is_ascii_alphanumeric()
            || character.is_ascii_whitespace()
            || matches!(
                character,
                '+' | '-' | '*' | '/' | '^' | '(' | ')' | '.' | ',' | '_' | '!'
            ))
        {
            return Err(format!("unsupported character in math source: {character}"));
        }
    }
    Ok(())
}

fn validate_integer(value: &str) -> Result<(), String> {
    let digits = if value.starts_with('+') || value.starts_with('-') {
        &value[1..]
    } else {
        value
    };
    if digits.is_empty() || digits.len() > 128 || !digits.chars().all(|c| c.is_ascii_digit()) {
        return Err("integer literals must contain an optional sign and 1 to 128 digits".into());
    }
    Ok(())
}

fn integer_is_zero(value: &str) -> bool {
    let digits = if value.starts_with('+') || value.starts_with('-') {
        &value[1..]
    } else {
        value
    };
    !digits.is_empty() && digits.chars().all(|c| c == '0')
}

fn validate_decimal(value: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 128 {
        return Err("decimal literals must contain 1 to 128 characters".into());
    }
    let bytes = value.as_bytes();
    let mut i = 0;
    if matches!(bytes.first(), Some(b'+') | Some(b'-')) {
        i += 1;
    }
    let mut digits = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        digits += 1;
        i += 1;
    }
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            digits += 1;
            i += 1;
        }
    }
    if digits == 0 {
        return Err("invalid decimal literal".into());
    }
    if i < bytes.len() && matches!(bytes[i], b'e' | b'E') {
        i += 1;
        if i < bytes.len() && matches!(bytes[i], b'+' | b'-') {
            i += 1;
        }
        let start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return Err("invalid decimal exponent".into());
        }
    }
    if i != bytes.len() {
        return Err("invalid decimal literal".into());
    }
    Ok(())
}

fn validate_precision(digits: u32) -> Result<(), String> {
    if digits == 0 || digits > MAX_PRECISION_DIGITS {
        return Err(format!(
            "precision must be between 1 and {MAX_PRECISION_DIGITS} digits"
        ));
    }
    Ok(())
}

fn default_precision() -> u32 {
    16
}
fn default_derivative_order() -> u32 {
    1
}

#[cfg(test)]
mod tests {
    use super::*;

    fn int(value: &str) -> MathExpr {
        MathExpr::Integer {
            value: value.into(),
        }
    }

    #[test]
    fn typed_expression_serializes_without_implicit_multiplication_ambiguity() {
        let expression = MathExpr::Multiply {
            factors: vec![
                MathExpr::Integer { value: "2".into() },
                MathExpr::Power {
                    base: Box::new(MathExpr::Symbol { name: "x".into() }),
                    exponent: Box::new(int("2")),
                },
            ],
        };
        assert_eq!(expression.to_symplex_source().unwrap(), "(2 * (x)^(2))");
    }

    #[test]
    fn rational_literals_are_exact_and_zero_denominators_are_rejected() {
        let valid = MathExpr::Rational {
            numerator: "-3".into(),
            denominator: "7".into(),
        };
        assert_eq!(valid.to_symplex_source().unwrap(), "(-3)/(7)");
        let invalid = MathExpr::Rational {
            numerator: "1".into(),
            denominator: "-0".into(),
        };
        assert!(invalid.to_symplex_source().is_err());
    }

    #[test]
    fn restricted_math_source_accepts_expressions_but_rejects_code() {
        let valid = MathExpr::Source {
            expression: "sin(x^2) + 2*x".into(),
        };
        assert_eq!(valid.to_symplex_source().unwrap(), "sin(x^2) + 2*x");
        let invalid = MathExpr::Source {
            expression: "x; std::process::exit(0)".into(),
        };
        assert!(invalid.to_symplex_source().is_err());
    }

    #[test]
    fn identifiers_reject_code_and_multiple_sign_integer_literals() {
        assert!(validate_identifier("x;exit").is_err());
        assert!(validate_integer("+-7").is_err());
        assert!(validate_integer("-7").is_ok());
    }

    #[test]
    fn ragged_matrices_are_rejected_at_ir_boundary() {
        let problem = MathProblem {
            schema_version: MATH_IR_SCHEMA_VERSION,
            problem_id: None,
            target: MathTarget::Matrix {
                rows: vec![vec![int("1"), int("2")], vec![int("3")]],
            },
            goal: MathGoal::Simplify,
            variables: Vec::new(),
            source: None,
        };
        assert!(problem.validate().is_err());
    }

    #[test]
    fn matrix_goal_operands_are_shape_checked() {
        let problem = MathProblem {
            schema_version: MATH_IR_SCHEMA_VERSION,
            problem_id: None,
            target: MathTarget::Matrix {
                rows: vec![vec![int("1"), int("2")], vec![int("3"), int("4")]],
            },
            goal: MathGoal::MatrixMultiply {
                other: vec![vec![int("1")], vec![int("2"), int("3")]],
            },
            variables: Vec::new(),
            source: None,
        };
        assert!(problem.validate().is_err());
    }

    #[test]
    fn derivative_order_and_precision_have_explicit_bounds() {
        let base = MathProblem {
            schema_version: MATH_IR_SCHEMA_VERSION,
            problem_id: None,
            target: MathTarget::Expression {
                expression: int("1"),
            },
            goal: MathGoal::Differentiate {
                variable: "x".into(),
                order: 0,
            },
            variables: Vec::new(),
            source: None,
        };
        assert!(base.validate().is_err());
        let precision = MathProblem {
            goal: MathGoal::EvaluateDecimal {
                digits: MAX_PRECISION_DIGITS + 1,
            },
            ..base
        };
        assert!(precision.validate().is_err());
    }
}
