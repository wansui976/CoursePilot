pub mod fill;
pub mod ir;
mod symplex_backend;

pub use ir::{
    MathAssumption, MathCapabilities, MathConstant, MathExpr, MathGoal, MathLimitDirection,
    MathProblem, MathRelation, MathResult, MathSource, MathStatus, MathTarget, MathVariable,
    MATH_IR_SCHEMA_VERSION,
};

pub fn execute(problem: MathProblem) -> MathResult {
    symplex_backend::execute(problem)
}

pub fn capabilities() -> MathCapabilities {
    symplex_backend::capabilities()
}
