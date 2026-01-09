
## Context

I am using the [ralph wiggum technique](https://ghuntley.com/ralph/) to generate code for a repo.

The first step of this is to generate a Product Requirements Document @plans/prd.json which contains the items to do.

The task format should be as following: 

```json
{
    "category": "functional",
    "description": "New chat button creates a fresh conversation",
    "steps": [
      "Navigate to main interface",
      "Click the 'New Chat' button",
      "Verify a new conversation is created",
      "Check that chat area shows welcome state",
      "Verify conversation appears in sidebar"
    ],
    "passes": false
  }
```

## Task

Have an ultrathink on what the features would be required to have an application that is built in EffectTS that allows someone to spin up a claude code instance for a one shot query.

It would be an effect long lived server that exposes a rest api that allows a user with api key to launch a claude code instance in a docker container and get the end result.

Claude code instances can take a while, so there would be a maximum number of running instances (lets say 5), and rest endpoints to check the status.

Claude code would have to be run in non-interactive mode in its docker container.

---

## References

- [effect solution patterns](https://www.effect.solutions/)
- [Claude code cli ref](https://code.claude.com/docs/en/cli-reference)