# Demo script and feedback form

For the Vietnam Chapter session. About 5 minutes of demo, then 10 minutes of questions and the feedback form. Replace `<domain>` with the production domain.

## Before the session

- [ ] `https://<domain>/healthz` returns 200, and `recheck.completed` appears in the log for last night.
- [ ] Freighter is installed, set to **Testnet**, and the account is funded through Friendbot. Confirm the wallet's current name (the SOW says "Varial (formerly Freighter)").
- [ ] The following are open in tabs: the lookup page, `/docs`, `/static/wallet.html`, and `evidence/poisoning.json` on GitHub.
- [ ] The DNS TXT record `payeecheck-verification=<account>` is live on `demo-biz.<domain>` (check with `dig TXT demo-biz.<domain>`).
- [ ] Screen recording is running for the evidence video.

## Script

| Time | Show | Say |
|---|---|---|
| 0:00 | Title slide or the README | "A bank transfer shows you the recipient's name. A stablecoin transfer shows you 56 characters, and a mistake cannot be reversed. PayeeCheck tells you who an address belongs to before you send." |
| 0:30 | Lookup page: paste Circle's USDC issuer | "No wallet connection needed. This address is verified as Circle, circle.com. Verified means circle.com lists it in its stellar.toml **and** the account points back to circle.com on chain. Either side alone could be faked." |
| 1:15 | Lookup page: paste an address that is not in the directory, then a mistyped one | "Unknown, so you are warned. A typo fails the checksum, so you are warned before anything else happens." |
| 1:45 | `/docs`, then the batch call with the 3-row CSV in a terminal | "Wallets and payout companies call the same check over the API. A whole payout file is checked in one request, with one result per row." |
| 2:30 | `evidence/poisoning.json` and the tx on stellar.expert | "Address poisoning: an attacker makes an address with the same first and last characters as one you have paid, and sends you a tiny payment so it shows up in your history. We staged this on testnet. PayeeCheck reads your payment history and flags it." |
| 3:15 | Demo wallet: paste the real payee and see verified, then paste the lookalike | "In the wallet, the check runs while you type. On the lookalike, the warning shows and **Sign** stays locked until you tick 'I understand the risk'. We advise; we never block." |
| 4:15 | Registration: `demo-biz.<domain>` signs the SEP-10 challenge in Freighter, then the lookup shows verified | "A business that is not an anchor can join by signing a challenge with its account and proving its domain with a DNS record." |
| 4:45 | Closing | "It is free to use today. We would like to know whether it fits your send flow: two minutes on the form, please." |

If something fails live, switch to the recorded clip of that step and keep going.

## Feedback form (5 questions)

Share the form as a link (Google Form or similar). Ask for a name and company so the report can cite at least 3 respondents.

1. **Role:** wallet team, payout company or anchor, finance team paying in USDC, or other.
2. **How often do you or your users send stablecoins to an address you have not paid before?** Never, monthly, weekly, or daily.
3. **How useful would this check be in your send flow?** 1 (not useful) to 5 (we would add it now). Why?
4. **Which warning matters most to you?** Unknown address, recently changed, lookalike (poisoning), wrong domain, or other.
5. **What would stop you from adopting it?** Free text: missing data, latency, trust in the directory, integration effort, or anything else.

After the session, summarise the answers in the final report: the count by role, the average for Q3 with quotes, the top answer for Q4, and the blockers from Q5.
