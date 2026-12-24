# Contributing

How to change Remote Server and send the change in.

## Set up

Follow [docs/development.md](docs/development.md) to get the code, build it and run the tests.

## Make a change

- Branch from `dev` and keep the change to one topic.
- Add or update a test when behavior changes.
- Update the page in `docs/` that covers it.
- Never commit settings, keys or credentials.
- `kumo/`, `crates/` and `protocol/` are the same in Remote Connect. Change both repositories, see [protocol/README.md](protocol/README.md#changing-it).
- `engine/` is a separate repository. Change it in [Remote Engine](https://github.com/useremote/engine).

## Open a pull request

Open it into `dev` and say what changed and how you tested it. CI must pass before it is merged.

Report security problems [privately](SECURITY.md), not in a pull request or issue.

## License

Your change is licensed under the same [MIT license](LICENSE) as the rest of the repository.
