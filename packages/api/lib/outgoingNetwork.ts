// Shared by the network list and its exact card count. $1 is the referring client.
export const outgoingNetworkSql = `
      SELECT DISTINCT
        sheet_id,
        referral_date,
        referral_address_text,
        id,
        name,
        mobile,
        address,
        is_client,
        status,
        link_kind
      FROM (
        -- Names on this mediator's sheets. A converted or linked name is shown
        -- as the client it became (followed through converted_to_lead_id; the
        -- old sheet-wide client join paired every name with every client of
        -- the sheet and hid the names behind them).
        SELECT
          rs.id as sheet_id,
          rs.referral_date,
          rs.referral_address_text,
          COALESCE(cli.id, can.id) as id,
          COALESCE(
            cli.name,
            NULLIF(TRIM(CONCAT_WS(' ', can.first_name, can.last_name)), ''),
            NULLIF(can.nickname, ''),
            CONCAT('#', can.id)
          ) as name,
          COALESCE(cli.mobile, can.mobile) as mobile,
          COALESCE(cli.detailed_address, can.address_text) as address,
          CASE WHEN cli.id IS NOT NULL THEN true ELSE false END as is_client,
          COALESCE(cli.candidate_status, can.status) as status,
          can.qualification_kind as link_kind
        FROM referral_sheets rs
        JOIN candidates can ON can.referral_sheet_id = rs.id
        LEFT JOIN clients cli ON cli.id = can.converted_to_lead_id AND cli.deleted_at IS NULL
        WHERE rs.referral_entity_id = $1 AND rs.referral_type = 'Client'

        UNION ALL

        -- Clients registered on this mediator's sheets without a name behind them.
        SELECT
          rs.id as sheet_id,
          rs.referral_date,
          rs.referral_address_text,
          cli.id,
          cli.name,
          cli.mobile,
          cli.detailed_address as address,
          true as is_client,
          cli.candidate_status as status,
          NULL::text as link_kind
        FROM referral_sheets rs
        JOIN clients cli ON cli.referral_sheet_id = rs.id AND cli.deleted_at IS NULL
        WHERE rs.referral_entity_id = $1 AND rs.referral_type = 'Client'
          AND NOT EXISTS (
            SELECT 1 FROM candidates sheet_can
             WHERE sheet_can.converted_to_lead_id = cli.id
               AND sheet_can.referral_sheet_id = rs.id
          )

        UNION ALL

        SELECT
          can.referral_sheet_id as sheet_id,
          can.referral_date,
          can.address_text as referral_address_text,
          COALESCE(cli.id, can.id) as id,
          COALESCE(
            cli.name,
            NULLIF(TRIM(CONCAT_WS(' ', can.first_name, can.last_name)), ''),
            NULLIF(can.nickname, ''),
            CONCAT('#', can.id)
          ) as name,
          COALESCE(cli.mobile, can.mobile) as mobile,
          COALESCE(cli.detailed_address, can.address_text) as address,
          CASE WHEN cli.id IS NOT NULL THEN true ELSE false END as is_client,
          COALESCE(cli.candidate_status, can.status) as status,
          can.qualification_kind as link_kind
        FROM candidates can
        LEFT JOIN clients cli ON cli.id = can.converted_to_lead_id
        WHERE can.referral_entity_id = $1
          AND can.referral_type = 'Client'
          AND can.referral_sheet_id IS NULL

        UNION ALL

        SELECT
          cli.referral_sheet_id as sheet_id,
          cli.referral_date,
          cli.referral_address_text,
          cli.id,
          cli.name,
          cli.mobile,
          cli.detailed_address as address,
          true as is_client,
          cli.candidate_status as status,
          NULL::text as link_kind
        FROM clients cli
        WHERE cli.referral_entity_id = $1
          AND cli.referrer_type = 'Client'
          AND cli.referral_sheet_id IS NULL
          AND NOT EXISTS (
            SELECT 1
            FROM candidates can
            WHERE can.converted_to_lead_id = cli.id
              AND can.referral_entity_id = $1
              AND can.referral_type = 'Client'
          )
      ) outgoing_network
      WHERE id IS NOT NULL
`;
