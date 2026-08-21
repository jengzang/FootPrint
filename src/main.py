from .db import init_db
from .process_flight import import_flight
from .process_tracks import import_updates
from .process_train import import_train


def main():
    init_db()
    import_updates()
    import_train()
    import_flight()


if __name__ == "__main__":
    main()
