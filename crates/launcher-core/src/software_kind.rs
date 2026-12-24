//! What a server jar is. A leaf module: `hosting` and `software` both use it, neither needs the other for it.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Software {
    /// Mojang's jar, or a mod loader on top of it.
    #[default]
    Vanilla,
    Paper,
    Purpur,
}

impl Software {
    pub fn is_vanilla(&self) -> bool {
        *self == Software::Vanilla
    }

    pub fn name(self) -> &'static str {
        match self {
            Software::Vanilla => "vanilla",
            Software::Paper => "paper",
            Software::Purpur => "purpur",
        }
    }
}
