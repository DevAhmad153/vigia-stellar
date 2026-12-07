#![no_std]
//! vigia rainfall oracle.
//!
//! An off-chain keeper (the vigia service) reports daily rainfall for weather
//! stations in Brazil's semi-arid Caatinga. Each `(station, day)` pair can be
//! written once: re-sending the same value is a no-op, so the keeper can retry
//! safely, and a different value is refused, so a buggy or compromised feed
//! can't rewrite history.
//!
//! Two releases are built from this source:
//! - release 1 (default): readings, latest value per station.
//! - release 2 (`--features v2`): adds a dry-day streak per station and a
//!   `drought` event once a station goes `DROUGHT_DAYS` days without rain.
//!
//! The storage layout is shared, so release 2 is installed over release 1 with
//! `ctg upgrade oracle` and every existing reading is kept.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, BytesN, Env,
    Symbol, Vec,
};

/// Readings are in tenths of a millimetre (`123` = 12.3 mm).
pub const MAX_RAIN_DMM: u32 = 5_000; // 500 mm in one day is far beyond any record in the region
/// A day with less than 1.0 mm counts as dry.
pub const DRY_BELOW_DMM: u32 = 10;
/// Consecutive dry days that raise a drought alert (release 2).
pub const DROUGHT_DAYS: u32 = 5;
pub const MAX_STATIONS: u32 = 32;

const DAY_LEDGERS: u32 = 17_280;
const BUMP_THRESHOLD: u32 = 15 * DAY_LEDGERS;
const BUMP_TO: u32 = 60 * DAY_LEDGERS;

#[cfg(not(feature = "v2"))]
pub const RELEASE: u32 = 1;
#[cfg(feature = "v2")]
pub const RELEASE: u32 = 2;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum OracleError {
    /// A different value was already recorded for this station and day.
    ConflictingReading = 1,
    /// More than `MAX_RAIN_DMM`: almost certainly a unit or feed error.
    ReadingTooLarge = 2,
    /// `MAX_STATIONS` stations are already tracked.
    TooManyStations = 3,
    /// Day 0 is reserved.
    InvalidDay = 4,
}

#[derive(Clone)]
#[contracttype]
enum DataKey {
    Admin,
    Reporter,
    Stations,
    Reading(Symbol, u32),
    Latest(Symbol),
    /// Release 2: consecutive dry days ending at `Latest`.
    DryStreak(Symbol),
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct Reading {
    /// Days since 1970-01-01 (UTC).
    pub day: u32,
    pub rain_dmm: u32,
}

#[cfg(not(feature = "v2"))]
#[contractevent(topics = ["reading"], data_format = "vec")]
pub struct ReadingRecorded {
    #[topic]
    pub station: Symbol,
    pub day: u32,
    pub rain_dmm: u32,
}

/// Release 2 appends the dry streak, so indexers can tell the schemas apart by length.
#[cfg(feature = "v2")]
#[contractevent(topics = ["reading"], data_format = "vec")]
pub struct ReadingRecorded {
    #[topic]
    pub station: Symbol,
    pub day: u32,
    pub rain_dmm: u32,
    pub dry_streak: u32,
}

#[cfg(feature = "v2")]
#[contractevent(topics = ["drought"], data_format = "vec")]
pub struct DroughtAlert {
    #[topic]
    pub station: Symbol,
    pub day: u32,
    pub dry_streak: u32,
}

#[contractevent(topics = ["upgrading"], data_format = "vec")]
pub struct Upgrading {
    pub from_release: u32,
    pub new_wasm_hash: BytesN<32>,
}

#[contractevent(topics = ["reporter_set"], data_format = "vec")]
pub struct ReporterSet {
    pub reporter: Address,
}

#[contract]
pub struct RainOracle;

#[contractimpl]
impl RainOracle {
    /// `admin` can upgrade and rotate the reporter. `reporter` is the keeper's
    /// hot key: it can only write readings.
    pub fn __constructor(env: Env, admin: Address, reporter: Address) {
        let store = env.storage().instance();
        store.set(&DataKey::Admin, &admin);
        store.set(&DataKey::Reporter, &reporter);
        store.set(&DataKey::Stations, &Vec::<Symbol>::new(&env));
        bump_instance(&env);
    }

    pub fn release(env: Env) -> u32 {
        let _ = env;
        RELEASE
    }

    /// Caatinga's scaffold convention; same value as `release`.
    pub fn version(env: Env) -> u32 {
        Self::release(env)
    }

    pub fn admin(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Admin).unwrap()
    }

    pub fn reporter(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Reporter).unwrap()
    }

    /// Rotate the keeper key without redeploying. Admin only.
    pub fn set_reporter(env: Env, reporter: Address) {
        Self::admin(env.clone()).require_auth();
        env.storage().instance().set(&DataKey::Reporter, &reporter);
        bump_instance(&env);
        ReporterSet { reporter }.publish(&env);
    }

    /// Install new WASM in place (used by `ctg upgrade`). Admin only.
    pub fn upgrade(env: Env, new_wasm_hash: BytesN<32>) {
        Self::admin(env.clone()).require_auth();
        Upgrading {
            from_release: RELEASE,
            new_wasm_hash: new_wasm_hash.clone(),
        }
        .publish(&env);
        env.deployer().update_current_contract_wasm(new_wasm_hash);
    }

    /// Record one day of rainfall. Reporter only.
    ///
    /// Returns `true` when the reading was stored and `false` when the exact
    /// same reading already existed (an idempotent retry; no event is emitted).
    pub fn report(env: Env, station: Symbol, day: u32, rain_dmm: u32) -> Result<bool, OracleError> {
        Self::reporter(env.clone()).require_auth();
        if day == 0 {
            return Err(OracleError::InvalidDay);
        }
        if rain_dmm > MAX_RAIN_DMM {
            return Err(OracleError::ReadingTooLarge);
        }

        let persistent = env.storage().persistent();
        let key = DataKey::Reading(station.clone(), day);
        if let Some(existing) = persistent.get::<_, u32>(&key) {
            return if existing == rain_dmm {
                Ok(false)
            } else {
                Err(OracleError::ConflictingReading)
            };
        }

        let latest_key = DataKey::Latest(station.clone());
        let latest: Option<Reading> = persistent.get(&latest_key);
        if latest.is_none() {
            let instance = env.storage().instance();
            let mut stations: Vec<Symbol> = instance.get(&DataKey::Stations).unwrap();
            if stations.len() >= MAX_STATIONS {
                return Err(OracleError::TooManyStations);
            }
            stations.push_back(station.clone());
            instance.set(&DataKey::Stations, &stations);
        }

        persistent.set(&key, &rain_dmm);
        persistent.extend_ttl(&key, BUMP_THRESHOLD, BUMP_TO);

        let is_newest = latest.as_ref().map_or(true, |l| day > l.day);
        if is_newest {
            persistent.set(&latest_key, &Reading { day, rain_dmm });
            persistent.extend_ttl(&latest_key, BUMP_THRESHOLD, BUMP_TO);
        }
        bump_instance(&env);

        #[cfg(not(feature = "v2"))]
        ReadingRecorded { station, day, rain_dmm }.publish(&env);

        #[cfg(feature = "v2")]
        {
            let dry_streak = if is_newest {
                update_dry_streak(&env, &station, latest.as_ref(), day, rain_dmm)
            } else {
                Self::dry_streak(env.clone(), station.clone())
            };
            ReadingRecorded {
                station: station.clone(),
                day,
                rain_dmm,
                dry_streak,
            }
            .publish(&env);
            if is_newest && dry_streak >= DROUGHT_DAYS {
                DroughtAlert {
                    station,
                    day,
                    dry_streak,
                }
                .publish(&env);
            }
        }

        Ok(true)
    }

    pub fn reading(env: Env, station: Symbol, day: u32) -> Option<u32> {
        env.storage().persistent().get(&DataKey::Reading(station, day))
    }

    pub fn latest(env: Env, station: Symbol) -> Option<Reading> {
        env.storage().persistent().get(&DataKey::Latest(station))
    }

    pub fn stations(env: Env) -> Vec<Symbol> {
        env.storage().instance().get(&DataKey::Stations).unwrap()
    }

    /// Release 2: consecutive dry days ending at the station's latest reading.
    #[cfg(feature = "v2")]
    pub fn dry_streak(env: Env, station: Symbol) -> u32 {
        env.storage()
            .persistent()
            .get(&DataKey::DryStreak(station))
            .unwrap_or(0)
    }
}

/// Streak continues only across consecutive days. A gap restarts the count.
#[cfg(feature = "v2")]
fn update_dry_streak(env: &Env, station: &Symbol, previous: Option<&Reading>, day: u32, rain_dmm: u32) -> u32 {
    let key = DataKey::DryStreak(station.clone());
    let persistent = env.storage().persistent();
    let streak = if rain_dmm >= DRY_BELOW_DMM {
        0
    } else {
        match previous {
            Some(p) if p.day + 1 == day && p.rain_dmm < DRY_BELOW_DMM => {
                // Release 1 never stored a streak, so a station that was already
                // dry before the upgrade starts from "at least yesterday".
                let prior: u32 = persistent.get(&key).unwrap_or(0);
                prior.max(1) + 1
            }
            _ => 1,
        }
    };
    persistent.set(&key, &streak);
    persistent.extend_ttl(&key, BUMP_THRESHOLD, BUMP_TO);
    streak
}

fn bump_instance(env: &Env) {
    env.storage().instance().extend_ttl(BUMP_THRESHOLD, BUMP_TO);
}

#[cfg(test)]
mod test;
