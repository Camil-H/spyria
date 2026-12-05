run "every_secret_is_long_enough_for_the_server_to_start_in_production" {
  command = apply

  assert {
    condition     = length(nonsensitive(output.values["token_secret"])) == 64
    error_message = "SPYRIA_TOKEN_SECRET signs HS512 tokens, so the server needs at least 64 characters"
  }
  assert {
    condition     = alltrue([for name in ["secrets_key", "setup_token"] : length(nonsensitive(output.values[name])) >= 32])
    error_message = "SPYRIA_SECRETS_KEY and SPYRIA_SETUP_TOKEN need at least 32 characters"
  }
}
