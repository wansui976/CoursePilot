//! 受限算术表达式验证原型。
//!
//! 只解析数字、变量 x、括号及 + - * / ^；不执行代码、不调用外部函数。
//! 数值抽样只报告“数值一致”，绝不冒充符号证明。

const MAX_INPUT_CHARS: usize = 512;
const MAX_NODES: usize = 256;
const MAX_EXPANDED_NODES: usize = 4096;
const MAX_DEPTH: usize = 48;
const MAX_ABS_EXPONENT: i32 = 16;
const SAMPLE_POINTS: [f64; 10] = [-3.0, -2.0, -1.0, -0.5, 0.0, 0.25, 0.5, 1.0, 2.0, 3.0];
const ABS_TOLERANCE: f64 = 1e-9;

#[derive(Debug, Clone, PartialEq)]
enum Expr {
    Number(f64),
    X,
    Neg(Box<Expr>),
    Add(Box<Expr>, Box<Expr>),
    Sub(Box<Expr>, Box<Expr>),
    Mul(Box<Expr>, Box<Expr>),
    Div(Box<Expr>, Box<Expr>),
    Pow(Box<Expr>, i32),
}
#[derive(Debug, Clone, PartialEq)]
enum Token {
    Number(f64),
    X,
    Plus,
    Minus,
    Star,
    Slash,
    Caret,
    LParen,
    RParen,
}

#[derive(Debug, Clone, PartialEq)]
pub enum VerifyError {
    EmptyInput,
    InputTooLong,
    InvalidCharacter(char),
    InvalidNumber,
    UnexpectedToken,
    MissingClosingParen,
    TooManyNodes,
    TooDeep,
    ExponentOutOfRange,
    NonFiniteResult,
}
impl std::fmt::Display for VerifyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for VerifyError {}

#[derive(Debug, Clone, PartialEq)]
pub struct NumericCheck {
    /// numerically_consistent_not_proof / counterexample_found / domain_mismatch_found / insufficient_sample_coverage。
    pub status: &'static str,
    pub points_checked: usize,
    pub points_skipped: usize,
    pub max_abs_error: f64,
    pub tolerance: f64,
    pub limitation: &'static str,
}

struct Parser {
    tokens: Vec<Token>,
    cursor: usize,
    nodes: usize,
}
impl Parser {
    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.cursor)
    }
    fn take(&mut self) -> Option<Token> {
        let token = self.tokens.get(self.cursor).cloned();
        if token.is_some() {
            self.cursor += 1;
        }
        token
    }
    fn node(&mut self, expr: Expr) -> Result<Expr, VerifyError> {
        self.nodes += 1;
        if self.nodes > MAX_NODES {
            return Err(VerifyError::TooManyNodes);
        }
        Ok(expr)
    }
    fn sum(&mut self, depth: usize) -> Result<Expr, VerifyError> {
        let mut lhs = self.product(depth + 1)?;
        loop {
            let op = match self.peek() {
                Some(Token::Plus) => 1,
                Some(Token::Minus) => 2,
                _ => break,
            };
            self.take();
            let rhs = self.product(depth + 1)?;
            lhs = self.node(if op == 1 {
                Expr::Add(Box::new(lhs), Box::new(rhs))
            } else {
                Expr::Sub(Box::new(lhs), Box::new(rhs))
            })?;
        }
        Ok(lhs)
    }
    fn product(&mut self, depth: usize) -> Result<Expr, VerifyError> {
        let mut lhs = self.unary(depth + 1)?;
        loop {
            let op = match self.peek() {
                Some(Token::Star) => 1,
                Some(Token::Slash) => 2,
                _ => break,
            };
            self.take();
            let rhs = self.unary(depth + 1)?;
            lhs = self.node(if op == 1 {
                Expr::Mul(Box::new(lhs), Box::new(rhs))
            } else {
                Expr::Div(Box::new(lhs), Box::new(rhs))
            })?;
        }
        Ok(lhs)
    }
    fn unary(&mut self, depth: usize) -> Result<Expr, VerifyError> {
        if depth > MAX_DEPTH {
            return Err(VerifyError::TooDeep);
        }
        match self.peek() {
            Some(Token::Plus) => {
                self.take();
                self.unary(depth + 1)
            }
            Some(Token::Minus) => {
                self.take();
                let inner = self.unary(depth + 1)?;
                self.node(Expr::Neg(Box::new(inner)))
            }
            _ => self.power(depth + 1),
        }
    }
    fn power(&mut self, depth: usize) -> Result<Expr, VerifyError> {
        let base = self.atom(depth + 1)?;
        if matches!(self.peek(), Some(Token::Caret)) {
            self.take();
            let sign = if matches!(self.peek(), Some(Token::Minus)) {
                self.take();
                -1
            } else if matches!(self.peek(), Some(Token::Plus)) {
                self.take();
                1
            } else {
                1
            };
            let exponent = match self.take() {
                Some(Token::Number(n)) if n.fract() == 0.0 && n <= i32::MAX as f64 => {
                    (n as i32) * sign
                }
                _ => return Err(VerifyError::ExponentOutOfRange),
            };
            if exponent.abs() > MAX_ABS_EXPONENT {
                return Err(VerifyError::ExponentOutOfRange);
            }
            return self.node(Expr::Pow(Box::new(base), exponent));
        }
        Ok(base)
    }
    fn atom(&mut self, depth: usize) -> Result<Expr, VerifyError> {
        if depth > MAX_DEPTH {
            return Err(VerifyError::TooDeep);
        }
        match self.take() {
            Some(Token::Number(n)) => self.node(Expr::Number(n)),
            Some(Token::X) => self.node(Expr::X),
            Some(Token::LParen) => {
                let inner = self.sum(depth + 1)?;
                if !matches!(self.take(), Some(Token::RParen)) {
                    return Err(VerifyError::MissingClosingParen);
                }
                Ok(inner)
            }
            _ => Err(VerifyError::UnexpectedToken),
        }
    }
}

fn tokenize(input: &str) -> Result<Vec<Token>, VerifyError> {
    if input.trim().is_empty() {
        return Err(VerifyError::EmptyInput);
    }
    if input.chars().count() > MAX_INPUT_CHARS {
        return Err(VerifyError::InputTooLong);
    }
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    let mut out = Vec::new();
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        let token = match c {
            '+' => {
                i += 1;
                Token::Plus
            }
            '-' => {
                i += 1;
                Token::Minus
            }
            '*' | '×' => {
                i += 1;
                Token::Star
            }
            '/' | '÷' => {
                i += 1;
                Token::Slash
            }
            '^' => {
                i += 1;
                Token::Caret
            }
            '(' => {
                i += 1;
                Token::LParen
            }
            ')' => {
                i += 1;
                Token::RParen
            }
            'x' | 'X' => {
                i += 1;
                Token::X
            }
            '0'..='9' | '.' => {
                let start = i;
                let mut dots = 0;
                while i < chars.len() && (chars[i].is_ascii_digit() || chars[i] == '.') {
                    if chars[i] == '.' {
                        dots += 1;
                    }
                    i += 1;
                }
                if dots > 1 {
                    return Err(VerifyError::InvalidNumber);
                }
                let raw: String = chars[start..i].iter().collect();
                let value = raw.parse::<f64>().map_err(|_| VerifyError::InvalidNumber)?;
                if !value.is_finite() {
                    return Err(VerifyError::InvalidNumber);
                }
                Token::Number(value)
            }
            other => return Err(VerifyError::InvalidCharacter(other)),
        };
        out.push(token);
        if out.len() > MAX_NODES * 2 {
            return Err(VerifyError::TooManyNodes);
        }
    }
    Ok(out)
}

/// 解析受限表达式。只接受显式乘法（例如 2*x），不猜测隐式乘法。
fn parse(input: &str) -> Result<Expr, VerifyError> {
    let mut parser = Parser {
        tokens: tokenize(input)?,
        cursor: 0,
        nodes: 0,
    };
    let expr = parser.sum(0)?;
    if parser.cursor != parser.tokens.len() {
        return Err(VerifyError::UnexpectedToken);
    }
    Ok(expr)
}
fn eval(expr: &Expr, x: f64) -> Result<f64, VerifyError> {
    let value = match expr {
        Expr::Number(n) => *n,
        Expr::X => x,
        Expr::Neg(a) => -eval(a, x)?,
        Expr::Add(a, b) => eval(a, x)? + eval(b, x)?,
        Expr::Sub(a, b) => eval(a, x)? - eval(b, x)?,
        Expr::Mul(a, b) => eval(a, x)? * eval(b, x)?,
        Expr::Div(a, b) => {
            let d = eval(b, x)?;
            if d.abs() <= f64::EPSILON {
                return Err(VerifyError::NonFiniteResult);
            }
            eval(a, x)? / d
        }
        Expr::Pow(a, n) => {
            let base = eval(a, x)?;
            if base.abs() <= f64::EPSILON && *n < 0 {
                return Err(VerifyError::NonFiniteResult);
            }
            base.powi(*n)
        }
    };
    if value.is_finite() {
        Ok(value)
    } else {
        Err(VerifyError::NonFiniteResult)
    }
}

fn clone_bounded(expr: &Expr, budget: &mut usize, depth: usize) -> Result<Expr, VerifyError> {
    if depth > MAX_DEPTH {
        return Err(VerifyError::TooDeep);
    }
    *budget += 1;
    if *budget > MAX_EXPANDED_NODES {
        return Err(VerifyError::TooManyNodes);
    }
    Ok(match expr {
        Expr::Number(n) => Expr::Number(*n),
        Expr::X => Expr::X,
        Expr::Neg(a) => Expr::Neg(Box::new(clone_bounded(a, budget, depth + 1)?)),
        Expr::Add(a, b) => Expr::Add(
            Box::new(clone_bounded(a, budget, depth + 1)?),
            Box::new(clone_bounded(b, budget, depth + 1)?),
        ),
        Expr::Sub(a, b) => Expr::Sub(
            Box::new(clone_bounded(a, budget, depth + 1)?),
            Box::new(clone_bounded(b, budget, depth + 1)?),
        ),
        Expr::Mul(a, b) => Expr::Mul(
            Box::new(clone_bounded(a, budget, depth + 1)?),
            Box::new(clone_bounded(b, budget, depth + 1)?),
        ),
        Expr::Div(a, b) => Expr::Div(
            Box::new(clone_bounded(a, budget, depth + 1)?),
            Box::new(clone_bounded(b, budget, depth + 1)?),
        ),
        Expr::Pow(a, n) => Expr::Pow(Box::new(clone_bounded(a, budget, depth + 1)?), *n),
    })
}

fn substitute_x_with_budget(
    expr: &Expr,
    replacement: &Expr,
    budget: &mut usize,
    depth: usize,
) -> Result<Expr, VerifyError> {
    if depth > MAX_DEPTH {
        return Err(VerifyError::TooDeep);
    }
    if matches!(expr, Expr::X) {
        return clone_bounded(replacement, budget, depth + 1);
    }
    *budget += 1;
    if *budget > MAX_EXPANDED_NODES {
        return Err(VerifyError::TooManyNodes);
    }
    Ok(match expr {
        Expr::Number(n) => Expr::Number(*n),
        Expr::X => unreachable!(),
        Expr::Neg(a) => Expr::Neg(Box::new(substitute_x_with_budget(
            a,
            replacement,
            budget,
            depth + 1,
        )?)),
        Expr::Add(a, b) => Expr::Add(
            Box::new(substitute_x_with_budget(a, replacement, budget, depth + 1)?),
            Box::new(substitute_x_with_budget(b, replacement, budget, depth + 1)?),
        ),
        Expr::Sub(a, b) => Expr::Sub(
            Box::new(substitute_x_with_budget(a, replacement, budget, depth + 1)?),
            Box::new(substitute_x_with_budget(b, replacement, budget, depth + 1)?),
        ),
        Expr::Mul(a, b) => Expr::Mul(
            Box::new(substitute_x_with_budget(a, replacement, budget, depth + 1)?),
            Box::new(substitute_x_with_budget(b, replacement, budget, depth + 1)?),
        ),
        Expr::Div(a, b) => Expr::Div(
            Box::new(substitute_x_with_budget(a, replacement, budget, depth + 1)?),
            Box::new(substitute_x_with_budget(b, replacement, budget, depth + 1)?),
        ),
        Expr::Pow(a, n) => Expr::Pow(
            Box::new(substitute_x_with_budget(a, replacement, budget, depth + 1)?),
            *n,
        ),
    })
}

fn substitute_x(expr: &Expr, replacement: &Expr) -> Result<Expr, VerifyError> {
    let mut budget = 0;
    substitute_x_with_budget(expr, replacement, &mut budget, 0)
}

fn differentiate_with_budget(
    expr: &Expr,
    budget: &mut usize,
    depth: usize,
) -> Result<Expr, VerifyError> {
    if depth > MAX_DEPTH {
        return Err(VerifyError::TooDeep);
    }
    *budget += 1;
    if *budget > MAX_EXPANDED_NODES {
        return Err(VerifyError::TooManyNodes);
    }
    let zero = || Expr::Number(0.0);
    let one = || Expr::Number(1.0);
    Ok(match expr {
        Expr::Number(_) => zero(),
        Expr::X => one(),
        Expr::Neg(a) => Expr::Neg(Box::new(differentiate_with_budget(a, budget, depth + 1)?)),
        Expr::Add(a, b) => Expr::Add(
            Box::new(differentiate_with_budget(a, budget, depth + 1)?),
            Box::new(differentiate_with_budget(b, budget, depth + 1)?),
        ),
        Expr::Sub(a, b) => Expr::Sub(
            Box::new(differentiate_with_budget(a, budget, depth + 1)?),
            Box::new(differentiate_with_budget(b, budget, depth + 1)?),
        ),
        Expr::Mul(a, b) => Expr::Add(
            Box::new(Expr::Mul(
                Box::new(differentiate_with_budget(a, budget, depth + 1)?),
                Box::new(clone_bounded(b, budget, depth + 1)?),
            )),
            Box::new(Expr::Mul(
                Box::new(clone_bounded(a, budget, depth + 1)?),
                Box::new(differentiate_with_budget(b, budget, depth + 1)?),
            )),
        ),
        Expr::Div(a, b) => Expr::Div(
            Box::new(Expr::Sub(
                Box::new(Expr::Mul(
                    Box::new(differentiate_with_budget(a, budget, depth + 1)?),
                    Box::new(clone_bounded(b, budget, depth + 1)?),
                )),
                Box::new(Expr::Mul(
                    Box::new(clone_bounded(a, budget, depth + 1)?),
                    Box::new(differentiate_with_budget(b, budget, depth + 1)?),
                )),
            )),
            Box::new(Expr::Pow(Box::new(clone_bounded(b, budget, depth + 1)?), 2)),
        ),
        Expr::Pow(a, n) => {
            if *n == 0 {
                zero()
            } else {
                Expr::Mul(
                    Box::new(Expr::Mul(
                        Box::new(Expr::Number(*n as f64)),
                        Box::new(Expr::Pow(
                            Box::new(clone_bounded(a, budget, depth + 1)?),
                            *n - 1,
                        )),
                    )),
                    Box::new(differentiate_with_budget(a, budget, depth + 1)?),
                )
            }
        }
    })
}

fn differentiate(expr: &Expr) -> Result<Expr, VerifyError> {
    let mut budget = 0;
    differentiate_with_budget(expr, &mut budget, 0)
}

fn compare_exprs(lhs: &Expr, rhs: &Expr) -> NumericCheck {
    let mut checked = 0;
    let mut skipped = 0;
    let mut max_error: f64 = 0.0;
    let mut mismatch = false;
    let mut domain_mismatch = false;
    for x in SAMPLE_POINTS {
        match (eval(lhs, x), eval(rhs, x)) {
            (Ok(a), Ok(b)) => {
                checked += 1;
                let error = (a - b).abs();
                max_error = max_error.max(error);
                if error > ABS_TOLERANCE * (1.0 + a.abs().max(b.abs())) {
                    mismatch = true;
                }
            }
            (Ok(_), Err(_)) | (Err(_), Ok(_)) => {
                skipped += 1;
                domain_mismatch = true;
            }
            (Err(_), Err(_)) => skipped += 1,
        }
    }
    NumericCheck {
        status: if domain_mismatch { "domain_mismatch_found" }
            else if mismatch { "counterexample_found" }
            else if checked == 0 { "insufficient_sample_coverage" }
            else { "numerically_consistent_not_proof" },
        points_checked: checked,
        points_skipped: skipped,
        max_abs_error: max_error,
        tolerance: ABS_TOLERANCE,
        limitation: "Finite numerical samples are not a symbolic proof; domains and singularities require separate analysis.",
    }
}

/// 验证第一类换元：f(x) 应与 g(u(x)) * u'(x) 数值一致。
/// transformed_integrand 中的 x 代表新变量 u。
pub fn compare_substitution_numerically(
    original_integrand: &str,
    substitution_u: &str,
    transformed_integrand: &str,
) -> Result<NumericCheck, VerifyError> {
    let original = parse(original_integrand)?;
    let u = parse(substitution_u)?;
    let transformed = parse(transformed_integrand)?;
    let du_dx = differentiate(&u)?;
    let transformed_in_x = substitute_x(&transformed, &u)?;
    let reconstructed = Expr::Mul(Box::new(transformed_in_x), Box::new(du_dx));
    Ok(compare_exprs(&original, &reconstructed))
}

/// 验证两层换元：v=h(u), u=g(x)，比较
/// f(x) 与 q(v(x))*h'(u(x))*g'(x)。
/// substitution_v_of_u 与 transformed_integrand_in_v 均用 x 作为其当前自变量。
pub fn compare_double_substitution_numerically(
    original_integrand: &str,
    substitution_u_of_x: &str,
    substitution_v_of_u: &str,
    transformed_integrand_in_v: &str,
) -> Result<NumericCheck, VerifyError> {
    let original = parse(original_integrand)?;
    let u = parse(substitution_u_of_x)?;
    let v_of_u = parse(substitution_v_of_u)?;
    let q_of_v = parse(transformed_integrand_in_v)?;

    let du_dx = differentiate(&u)?;
    let dv_du = differentiate(&v_of_u)?;
    let dv_du_at_u = substitute_x(&dv_du, &u)?;
    let v_of_x = substitute_x(&v_of_u, &u)?;
    let q_of_x = substitute_x(&q_of_v, &v_of_x)?;

    let chain = Expr::Mul(
        Box::new(Expr::Mul(Box::new(q_of_x), Box::new(dv_du_at_u))),
        Box::new(du_dx),
    );
    Ok(compare_exprs(&original, &chain))
}

/// 验证候选不定积分：对候选原函数求导，再与被积函数进行数值比较。
/// 该检查不验证积分常数，也不证明定义域、奇点或全局恒等式。
pub fn compare_antiderivative_numerically(
    candidate_integral: &str,
    integrand: &str,
) -> Result<NumericCheck, VerifyError> {
    compare_derivative_numerically(candidate_integral, integrand)
}

/// 对原表达式执行符号求导，再与候选导数做固定点数数值比较。
/// 求导规则是符号变换；候选匹配仍是数值抽样，不构成候选恒等式证明。
pub fn compare_derivative_numerically(
    expression: &str,
    candidate: &str,
) -> Result<NumericCheck, VerifyError> {
    let source = parse(expression)?;
    let derivative = differentiate(&source)?;
    let candidate = parse(candidate)?;
    Ok(compare_exprs(&derivative, &candidate))
}

/// 固定点数抽样。通过仅表示抽样点上未发现差异，不表示恒等式成立。
pub fn compare_numerically(lhs: &str, rhs: &str) -> Result<NumericCheck, VerifyError> {
    let lhs = parse(lhs)?;
    let rhs = parse(rhs)?;
    Ok(compare_exprs(&lhs, &rhs))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn arithmetic_precedence_and_parentheses_are_respected() {
        assert_eq!(eval(&parse("2 + 3*x^2").unwrap(), 2.0).unwrap(), 14.0);
        assert_eq!(eval(&parse("(2 + 3)*x").unwrap(), 2.0).unwrap(), 10.0);
        assert_eq!(eval(&parse("-x^2").unwrap(), 3.0).unwrap(), -9.0);
    }
    #[test]
    fn numerical_comparison_never_claims_symbolic_proof() {
        let result = compare_numerically("(x^2 - 1)/(x - 1)", "x + 1").unwrap();
        assert_eq!(result.status, "domain_mismatch_found");
        assert!(result.points_skipped > 0);
        assert!(result.points_checked > 0);
    }
    #[test]
    fn numerical_comparison_finds_a_counterexample() {
        assert_eq!(
            compare_numerically("x^2", "x + 1").unwrap().status,
            "counterexample_found"
        );
    }
    #[test]
    fn rejects_code_unknown_functions_and_oversized_powers() {
        assert!(parse("sin(x)").is_err());
        assert!(parse("x; std::process::exit(0)").is_err());
        assert_eq!(parse("x^999").unwrap_err(), VerifyError::ExponentOutOfRange);
    }
    #[test]
    fn polynomial_derivative_matches_expected_candidate_numerically() {
        let result = compare_derivative_numerically("x^3 - 2*x + 5", "3*x^2 - 2").unwrap();
        assert_eq!(result.status, "numerically_consistent_not_proof");
    }
    #[test]
    fn polynomial_derivative_rejects_a_wrong_candidate() {
        let result = compare_derivative_numerically("x^3 - 2*x + 5", "x^2 - 2").unwrap();
        assert_eq!(result.status, "counterexample_found");
    }
    #[test]
    fn candidate_antiderivative_is_checked_by_differentiation() {
        let result = compare_antiderivative_numerically("x^3 + 2*x", "3*x^2 + 2").unwrap();
        assert_eq!(result.status, "numerically_consistent_not_proof");
    }
    #[test]
    fn incorrect_antiderivative_is_rejected() {
        let result = compare_antiderivative_numerically("x^3 + 2*x", "3*x^2 - 2").unwrap();
        assert_eq!(result.status, "counterexample_found");
    }
    #[test]
    fn nonlinear_substitution_chain_rule_matches_integrand() {
        let result = compare_substitution_numerically("2*x*(x^2+1)^2", "x^2+1", "x^2").unwrap();
        assert_eq!(result.status, "numerically_consistent_not_proof");
    }
    #[test]
    fn affine_substitution_chain_rule_matches_integrand() {
        let result = compare_substitution_numerically("2*(2*x+1)^2", "2*x+1", "x^2").unwrap();
        assert_eq!(result.status, "numerically_consistent_not_proof");
    }
    #[test]
    fn incorrect_substitution_factor_is_rejected() {
        let result = compare_substitution_numerically("2*x*(x^2+1)^2", "x^2+1", "2*x^2").unwrap();
        assert_eq!(result.status, "counterexample_found");
    }
    #[test]
    fn double_substitution_chain_rule_matches_integrand() {
        // u=x^2+1, v=u+1, q(v)=v^2; q(v)*dv/du*du/dx = 4*x*(x^2+2)^2
        let result =
            compare_double_substitution_numerically("2*x*(x^2+2)^2", "x^2+1", "x+1", "x^2")
                .unwrap();
        assert_eq!(result.status, "numerically_consistent_not_proof");
    }
    #[test]
    fn double_substitution_rejects_wrong_chain_factor() {
        let result =
            compare_double_substitution_numerically("4*x*(x^2+2)^2", "x^2+1", "x+1", "3*x^2")
                .unwrap();
        assert_eq!(result.status, "counterexample_found");
    }
    #[test]
    fn no_common_defined_sample_points_are_not_reported_as_consistent() {
        let result = compare_numerically("1/0", "2/0").unwrap();
        assert_eq!(result.status, "insufficient_sample_coverage");
        assert_eq!(result.points_checked, 0);
    }
    #[test]
    fn division_by_zero_is_skipped_not_treated_as_equal() {
        let result = compare_numerically("1/x", "1/x").unwrap();
        assert!(result.points_skipped > 0);
        assert_eq!(result.status, "numerically_consistent_not_proof");
    }
}
