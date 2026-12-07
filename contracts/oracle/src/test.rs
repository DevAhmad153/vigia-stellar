extern crate std;

use super::*;
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Events as _, MockAuth, MockAuthInvoke},
    BytesN, Env, IntoVal,
};

struct Setup {
    env: Env,
    client: RainOracleClient<'static>,
    admin: Address,
    reporter: Address,
}

fn setup() -> Setup {
    let env = Env::default();
    let admin = Address::generate(&env);
    let reporter = Address::generate(&env);
    let id = env.register(RainOracle, (admin.clone(), reporter.clone()));
    let client = RainOracleClient::new(&env, &id);
    Setup { env, client, admin, reporter }
}

fn reading_events(env: &Env) -> usize {
    env.events().all().events().len()
}

#[test]
fn constructor_sets_roles() {
    let s = setup();
    assert_eq!(s.client.admin(), s.admin);
    assert_eq!(s.client.reporter(), s.reporter);
    assert_eq!(s.client.release(), RELEASE);
    assert_eq!(s.client.version(), RELEASE);
    assert_eq!(s.client.stations().len(), 0);
}

#[test]
fn report_stores_reading_and_latest() {
    let s = setup();
    s.env.mock_all_auths();
    let petrolina = symbol_short!("petrolina");
    assert!(s.client.report(&petrolina, &20_000, &123));
    assert_eq!(s.client.reading(&petrolina, &20_000), Some(123));
    assert_eq!(s.client.latest(&petrolina), Some(Reading { day: 20_000, rain_dmm: 123 }));
    assert_eq!(s.client.stations().len(), 1);
}

#[test]
fn same_reading_twice_is_an_idempotent_no_op() {
    let s = setup();
    s.env.mock_all_auths();
    let st = symbol_short!("crato");
    assert!(s.client.report(&st, &20_000, &40));
    let events_after_first = reading_events(&s.env);
    assert!(events_after_first > 0);
    // Retrying the exact same reading succeeds, stores nothing new and emits nothing.
    assert!(!s.client.report(&st, &20_000, &40));
    assert_eq!(reading_events(&s.env), 0, "a duplicate must not emit events");
    assert_eq!(s.client.stations().len(), 1);
}

#[test]
fn conflicting_reading_is_refused() {
    let s = setup();
    s.env.mock_all_auths();
    let st = symbol_short!("mossoro");
    s.client.report(&st, &20_000, &40);
    assert_eq!(
        s.client.try_report(&st, &20_000, &41),
        Err(Ok(OracleError::ConflictingReading))
    );
    assert_eq!(s.client.reading(&st, &20_000), Some(40));
}

#[test]
fn implausible_values_are_refused() {
    let s = setup();
    s.env.mock_all_auths();
    let st = symbol_short!("quixada");
    assert_eq!(
        s.client.try_report(&st, &20_000, &(MAX_RAIN_DMM + 1)),
        Err(Ok(OracleError::ReadingTooLarge))
    );
    assert_eq!(s.client.try_report(&st, &0, &10), Err(Ok(OracleError::InvalidDay)));
    assert!(s.client.report(&st, &20_000, &MAX_RAIN_DMM));
}

#[test]
fn older_day_does_not_move_latest() {
    let s = setup();
    s.env.mock_all_auths();
    let st = symbol_short!("crato");
    s.client.report(&st, &20_005, &0);
    s.client.report(&st, &20_003, &77);
    assert_eq!(s.client.latest(&st), Some(Reading { day: 20_005, rain_dmm: 0 }));
    assert_eq!(s.client.reading(&st, &20_003), Some(77));
}

#[test]
fn station_limit_is_enforced() {
    let s = setup();
    s.env.mock_all_auths();
    for i in 0..MAX_STATIONS {
        let name = Symbol::new(&s.env, &std::format!("s{i}"));
        s.client.report(&name, &20_000, &1);
    }
    let extra = symbol_short!("extra");
    assert_eq!(s.client.try_report(&extra, &20_000, &1), Err(Ok(OracleError::TooManyStations)));
}

#[test]
fn only_the_reporter_can_report() {
    let s = setup();
    let intruder = Address::generate(&s.env);
    let st = symbol_short!("crato");
    let args = (st.clone(), 20_000u32, 5u32).into_val(&s.env);
    s.env.mock_auths(&[MockAuth {
        address: &intruder,
        invoke: &MockAuthInvoke {
            contract: &s.client.address,
            fn_name: "report",
            args,
            sub_invokes: &[],
        },
    }]);
    assert!(s.client.try_report(&st, &20_000, &5).is_err());

    s.env.mock_auths(&[MockAuth {
        address: &s.reporter,
        invoke: &MockAuthInvoke {
            contract: &s.client.address,
            fn_name: "report",
            args: (st.clone(), 20_000u32, 5u32).into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    assert!(s.client.report(&st, &20_000, &5));
}

#[test]
fn admin_cannot_report_and_reporter_cannot_rotate_or_upgrade() {
    let s = setup();
    let st = symbol_short!("crato");
    // Admin signature is not enough to write a reading.
    s.env.mock_auths(&[MockAuth {
        address: &s.admin,
        invoke: &MockAuthInvoke {
            contract: &s.client.address,
            fn_name: "report",
            args: (st.clone(), 20_000u32, 5u32).into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    assert!(s.client.try_report(&st, &20_000, &5).is_err());

    // The keeper's hot key can't rotate itself or swap the code.
    let new_reporter = Address::generate(&s.env);
    s.env.mock_auths(&[MockAuth {
        address: &s.reporter,
        invoke: &MockAuthInvoke {
            contract: &s.client.address,
            fn_name: "set_reporter",
            args: (new_reporter.clone(),).into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    assert!(s.client.try_set_reporter(&new_reporter).is_err());

    let hash = BytesN::from_array(&s.env, &[7u8; 32]);
    s.env.mock_auths(&[MockAuth {
        address: &s.reporter,
        invoke: &MockAuthInvoke {
            contract: &s.client.address,
            fn_name: "upgrade",
            args: (hash.clone(),).into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    assert!(s.client.try_upgrade(&hash).is_err());
}

#[test]
fn admin_rotates_reporter() {
    let s = setup();
    s.env.mock_all_auths();
    let next = Address::generate(&s.env);
    s.client.set_reporter(&next);
    assert_eq!(s.client.reporter(), next);
}

#[cfg(feature = "v2")]
mod release2 {
    use super::*;

    #[test]
    fn dry_streak_counts_consecutive_dry_days() {
        let s = setup();
        s.env.mock_all_auths();
        let st = symbol_short!("petrolina");
        s.client.report(&st, &100, &0);
        assert_eq!(s.client.dry_streak(&st), 1);
        s.client.report(&st, &101, &9);
        assert_eq!(s.client.dry_streak(&st), 2);
        s.client.report(&st, &102, &250);
        assert_eq!(s.client.dry_streak(&st), 0, "rain resets the streak");
        s.client.report(&st, &103, &0);
        s.client.report(&st, &105, &0);
        assert_eq!(s.client.dry_streak(&st), 1, "a missing day restarts the count");
    }

    #[test]
    fn drought_alert_fires_at_threshold() {
        let s = setup();
        s.env.mock_all_auths();
        let st = symbol_short!("mossoro");
        for d in 0..DROUGHT_DAYS - 1 {
            s.client.report(&st, &(200 + d), &0);
            assert_eq!(reading_events(&s.env), 1, "only the reading event before the threshold");
        }
        s.client.report(&st, &(200 + DROUGHT_DAYS - 1), &0);
        assert_eq!(reading_events(&s.env), 2, "reading + drought");
        assert_eq!(s.client.dry_streak(&st), DROUGHT_DAYS);
    }

    #[test]
    fn backfilled_day_keeps_the_current_streak() {
        let s = setup();
        s.env.mock_all_auths();
        let st = symbol_short!("crato");
        s.client.report(&st, &300, &0);
        s.client.report(&st, &301, &0);
        s.client.report(&st, &250, &999);
        assert_eq!(s.client.dry_streak(&st), 2);
    }
}
