#!/usr/bin/env node
/**
 * Sets up and checks Pemcora's side of Stripe (build plan E1e). M.D. runs it;
 * docs/editions/stripe.md says when.
 *
 *   node scripts/stripe-setup.mjs           makes the products and prices that are
 *                                           missing, then checks everything
 *   node scripts/stripe-setup.mjs --check   only checks
 *
 * It asks for the Stripe secret key (the test one, sk_test_…) without showing
 * it, or reads STRIPE_SECRET_KEY if that's set. The key is used for this run
 * only: never written anywhere. A live key is refused unless --live is passed.
 *
 * It makes only what's missing and never changes or archives a price Stripe
 * already has: anything wrong is reported, to fix by hand. With a live key it
 * leaves out the packs a licensed electrician hasn't checked yet (`proposed` in
 * src/data/packs); run it again once one has been.
 */
import readline from 'node:readline'
import { checkSettings, isLiveKey, keyProblem, setUpCatalogue, stripeClient } from './stripe-setup-lib.mjs'

const args = new Set(process.argv.slice(2))

function askHidden(question) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true })
    rl._writeToOutput = text => {
      // Show the question, nothing typed after it.
      if (text.includes(question)) rl.output.write(text)
    }
    rl.question(question, answer => {
      rl.close()
      process.stdout.write('\n')
      resolve(answer.trim())
    })
  })
}

const key = process.env.STRIPE_SECRET_KEY || (await askHidden('Stripe secret key (sk_test_…), not shown: '))
const wrong = keyProblem(key, { live: args.has('--live') })
if (wrong) {
  console.error(wrong)
  process.exit(1)
}
const stripe = stripeClient(key)

try {
  console.log(args.has('--check') ? 'Checking the products and prices…' : 'Making the products and prices that are missing…')
  const made = await setUpCatalogue(stripe, { make: !args.has('--check'), live: isLiveKey(key) })
  made.lines.forEach(line => console.log(`  ${line}`))
  console.log('Checking the settings made by hand…')
  const checked = await checkSettings(stripe)
  checked.lines.forEach(line => console.log(`  ${line}`))
  const ok = made.ok && checked.ok
  console.log(ok ? '\nAll set.' : '\nSome things need fixing: see the ✗ lines above, and docs/editions/stripe.md.')
  process.exit(ok ? 0 : 1)
} catch (e) {
  console.error(`\n${e.message}`)
  process.exit(1)
}
