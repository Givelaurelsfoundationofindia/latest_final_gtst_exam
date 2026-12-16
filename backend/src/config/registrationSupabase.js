const { getRegistrationSupabaseClient } = require("./supabase");

// Thin compatibility module exposing the read-only Registration Supabase client
// while delegating construction cleanly to config/supabase.js so existing tests
// can still substitute stubs via require.cache[.../registrationSupabase.js].
module.exports = new Proxy({}, {
    get(_target, prop) {
        return getRegistrationSupabaseClient()[prop];
    }
});
