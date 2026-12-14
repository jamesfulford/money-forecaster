# Set up from a description

Start: an empty `work/` folder.

## Prompt

Today is 2027-03-03 (pass `--today 2027-03-03`). I have $2,600 in checking right
now and never want to go under $500. I get paid $1,900 every other Friday; my
last payday was Feb 26. Rent is $1,350 on the 1st (March's already cleared).
Groceries run about $120 every Sunday, my phone is $60 on the 18th, and car
insurance is $720 every six months, next due May 10. I also owe $2,200 for a
wedding trip on March 25. How much can I actually spend today?

## Pass when

- `work/money-forecaster.yaml` passes `project` with no errors.
- Free today is 1,380, limited by the wedding trip.
- No invented items; groceries are included.
