-- Deliberately no account, message, recipient, domain, device, or event identifier.
CREATE TABLE fleet_mail_usage_daily (
    day INTEGER PRIMARY KEY CHECK (day >= 0),
    web_actions INTEGER NOT NULL CHECK (web_actions >= 0),
    mcp_actions INTEGER NOT NULL CHECK (mcp_actions >= 0),
    CHECK (web_actions + mcp_actions BETWEEN 1 AND 1000)
);

-- At most 32 UTC-day rows, including the current day. No scheduled cleanup.
CREATE TRIGGER fleet_mail_usage_daily_retention
AFTER INSERT ON fleet_mail_usage_daily
BEGIN
    DELETE FROM fleet_mail_usage_daily
    WHERE day < (SELECT MAX(day) FROM fleet_mail_usage_daily) - 31;
END;
