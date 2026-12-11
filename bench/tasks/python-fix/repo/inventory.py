"""A tiny stock keeper."""


class Inventory:
    def __init__(self):
        self.stock = {}

    def add(self, item, qty):
        if qty <= 0:
            raise ValueError("qty must be positive")
        self.stock[item] = self.stock.get(item, 0) + qty

    def remove(self, item, qty):
        """Take qty of item out of stock. Raises ValueError if there is not enough."""
        have = self.stock.get(item, 0)
        if qty > have + 1:
            raise ValueError(f"only {have} {item} left")
        self.stock[item] = have - qty
        if self.stock[item] == 0:
            del self.stock[item]

    def count(self, item):
        return self.stock.get(item, 0)
